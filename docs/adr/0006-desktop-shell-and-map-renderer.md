# 0006: Tauri 2 for desktop and PixiJS for maps

Status: accepted, 2026-12-24. The drawing checks pass in CI on macOS, Windows and Linux desktop. **Speed on real Windows and Linux hardware is untested.**

## Context

Tauri uses the system webview, so rendering differs by platform. Electron would ship one browser engine but a much larger app. Map scenes need many sprites, masks and blending.

## Decision

Use Tauri 2 and PixiJS 8 with WebGL. PixiJS is used directly, not through React. `pixi.js/unsafe-eval` is imported so shaders work without allowing `eval` in the Content Security Policy.

## Spike

The spike draws an 8192 px map in 64 tiles with 200 rotating tokens while panning and zooming, then adds 500 walls, 20 additive lights and a mask. Seven checks read pixels back or look for WebGL errors.

Measured on a MacBook Pro (M1 Pro, macOS 27.3), before the split described below:

| Where                            | Checks | Map and tokens | Plus walls, lights and mask |
| -------------------------------- | ------ | -------------- | --------------------------- |
| Tauri desktop app (WKWebView)    | 7 of 7 | 54 fps         | 60 fps                      |
| Chromium with GPU                | 7 of 7 | 50 fps         | 60 fps                      |
| Playwright WebKit                | 7 of 7 | 44 fps         | 59 fps                      |
| Playwright Firefox               | 7 of 7 | 115 fps        | 120 fps                     |
| Chromium with software rendering | 7 of 7 | 2 fps          | 3 fps                       |

The first scene includes uploading every map tile, about 256 MB, which likely explains its lower average: in the desktop app 95% of frames took 17 ms or less. The real engine should load tiles gradually. The Playwright WebKit, Firefox and software runs shared the machine with other tests.

### Covered windows

An earlier version of the desktop check sometimes hung. The cause reproduces on macOS: **when another window fully covers the app, the system never draws a frame, and after about seven seconds it suspends most of the page's work, including JavaScript timers.** The page then can't even report that it is stuck. The original hangs had the same symptoms, but the window's state wasn't recorded, so the match is very likely, not proven.

| Condition on macOS                                         | Frames | Timers                      |
| ---------------------------------------------------------- | ------ | --------------------------- |
| Visible                                                    | Yes    | Yes                         |
| App hidden                                                 | No     | Worked for 15 seconds       |
| Fully covered                                              | No     | Mostly stop after 7 seconds |
| Fully covered, with `backgroundThrottling` set to disabled | No     | Worked for 15 seconds       |

No setting we tried makes a covered window draw, so a check that waits for frames can't be reliable in CI. The spike is split in two:

| Part                  | Waits for frames | Where it runs                                                |
| --------------------- | ---------------- | ------------------------------------------------------------ |
| Drawing checks        | No               | CI, in three browsers and the desktop webview                |
| Frame rate diagnostic | Yes              | By hand, with "Run check" on the page and the window visible |

- All seven drawing checks are unchanged. They render directly and read pixels back. The WebGL error check follows 20 full renders of the large map, and the diagnostic checks for errors again after its frames. CI also requires that exactly these seven ran.
- On macOS they passed in all 70 desktop launches: 30 visible and 40 confirmed as covered. The last 32 used the final code.
- The frame rate diagnostic reports when no frame is drawn for 15 seconds. If macOS suspends the page first, it can't report until the window is visible again.
- The test-only desktop build stops itself with an error after 90 seconds, from a native thread, if the page never reports. It also disables throttling. The real app does neither.

### First CI run

The CI workflow runs the drawing checks on macOS, Windows and Linux. Results of [the first run](https://github.com/MuhammadMannan/sable-atlas/actions/runs/51672462390), for commit `d648dda`:

| Job                    | Result                                                  |
| ---------------------- | ------------------------------------------------------- |
| Windows desktop        | Passed, 7 of 7 drawing checks                           |
| Linux desktop          | Passed, 7 of 7 drawing checks                           |
| Chromium browser tests | Passed                                                  |
| WebKit browser tests   | Passed                                                  |
| Firefox browser tests  | **Failed:** WebGL didn't start, so no drawing check ran |
| macOS desktop          | **Not verified:** GitHub had no macOS machine available |

**The Firefox failure came from the test machine, not from our drawing code.** Its error was `Exhausted GL driver options`. We compared setups on the same CI image:

| Setup                                                     | WebGL in Firefox          |
| --------------------------------------------------------- | ------------------------- |
| Headless, no display                                      | Fails                     |
| Same, with more Mesa packages, or software drawing forced | Fails                     |
| Headless, with a virtual display (Xvfb)                   | Works, through `llvmpipe` |
| Normal window, with a virtual display (Xvfb)              | Works, through `llvmpipe` |

Firefox on Linux needs a display to create a WebGL context, even when headless. The image already has Mesa's software renderer, so CI runs the tests with `xvfb-run`. **The display is required, but it isn't always enough**, as described under "Firefox's first start".

### Follow-up CI run

Results of [run 51700570882](https://github.com/MuhammadMannan/sable-atlas/actions/runs/51700570882), for commit `64678a2`, with the virtual display added:

| Job                    | Result                        |
| ---------------------- | ----------------------------- |
| macOS desktop          | Passed, 7 of 7 drawing checks |
| Windows desktop        | Passed, 7 of 7 drawing checks |
| Linux desktop          | Passed, 7 of 7 drawing checks |
| Chromium browser tests | Passed                        |
| Firefox browser tests  | Passed                        |
| WebKit browser tests   | Passed                        |
| DCO check              | Passed                        |

### Firefox's first start

Firefox later failed again in CI, with the display in place. When it starts on Linux, a helper program (`glxtest`) checks the graphics, and Firefox waits at most 4 seconds for it. If the helper is late, that browser has no WebGL until it is restarted. The first start on a new CI machine is the slow one, probably because Mesa's large libraries are read from disk for the first time.

[Diagnosis](https://github.com/MuhammadMannan/sable-atlas/actions/runs/51716166213) on 20 new machines, without retries:

| Test                                            | WebGL failed                             |
| ----------------------------------------------- | ---------------------------------------- |
| First start, one Firefox at a time              | 1 of 8 machines                          |
| First start, two at once                        | 1 of 8 machines                          |
| First run of our browser tests                  | 1 of 3 machines                          |
| Every later start or test run on those machines | 0 of 776 starts, 0 of 15 test runs       |
| Helper delayed on purpose by 0, 2 or 3 seconds  | 0 of 12 starts                           |
| Helper delayed on purpose by 5 or 6 seconds     | 8 of 8 starts, with the same WebGL error |

Running two at once made no measurable difference.

**CI therefore starts Firefox once and closes it before the tests.** This warm-up isn't a test. It logs the helper's time, any timeout and any WebGL error, and a failed warm-up is shown as an error on its own step. The tests then run once, without retries, and must pass by themselves.

Validation on 80 new machines, in [two](https://github.com/MuhammadMannan/sable-atlas/actions/runs/51717027203) [runs](https://github.com/MuhammadMannan/sable-atlas/actions/runs/51717589177) of 40. The second run used the final script, which also logs the WebGL error:

| Result                                         | Machines |
| ---------------------------------------------- | -------- |
| Warm-up hit the time limit and had no WebGL    | 12 of 80 |
| Tests failed because of the time limit         | 0 of 80  |
| **Tests failed for another reason, see below** | 1 of 80  |

**One rare failure is not explained or fixed.** On one machine the helper had answered in time, but Firefox's first attempt to create a WebGL context failed inside the graphics driver (`tryNativeGL`, with no further reason). The other Firefox on that machine drew correctly. The warm-up can't prevent this, so the Firefox job may still fail occasionally. Don't hide it with retries: the test output now includes Firefox's full message, which tells the two failures apart.

**CI shows that maps draw correctly, not that they draw fast.** It doesn't measure frame rate, and its machines don't represent real Windows or Linux hardware.

## Consequences

- If Windows fails, revisit Electron. Linux desktop is best-effort, with the web app as its fallback.
- The map must tolerate long gaps between frames, and nothing but drawing may depend on them.
- Frame rate on typical Windows hardware is still unknown and needs a real machine.
- Delete the spike when `packages/map` replaces it.
