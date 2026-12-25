# 0013: Design system

Status: accepted, 2026-12-25. The tokens, both themes and the first controls are built in `packages/ui`, with a preview at `/design`. The shell and the theme setting are built in `apps/client`. **Not built yet:** campaign navigation, "Go to…", campaign covers, and controls that no screen needs yet. They follow in Phase 1B ([plan](../phase-1-plan.md)).

## Context

Sable Atlas should look like an editorial graphic novel, not a parchment fantasy site or a generic dashboard. It also has to stay readable for hours, in a browser and on the desktop, with artwork from any setting.

Inspiration, not templates: Citizen Sleeper, Rollerdrome, Obsidian, Linear, Foundry VTT and LegendKeeper.

## Decision

### Color

| Name     | Hex       | Role                                         |
| -------- | --------- | -------------------------------------------- |
| Obsidian | `#17191D` | Page in the dark theme, text in the light    |
| Slate    | `#272B32` | Panels in the dark theme                     |
| Ivory    | `#E9E1D1` | Text in the dark theme, surface in the light |
| Ember    | `#D9894B` | "Act here" or "you are here"                 |
| Teal     | `#629D98` | Shared with others                           |
| Crimson  | `#A64E50` | Danger, and nothing else                     |

- Code uses role names such as `action` and `danger`, never color names. `packages/ui/src/theme.css` holds the values, and supporting shades exist only where a palette color isn't readable enough.
- **Crimson isn't readable as text on dark surfaces,** and Ember and Teal aren't on light ones. Each has a text shade for that.
- **Dark is the default.** Light is a full theme with the same roles. Following the system setting is a choice, not the default.
- Meaning never depends on color alone. An audience label always says who can see something.
- Campaign artwork varies, but it never recolors controls. That keeps contrast predictable.

### Type

| Font                    | Use                                 |
| ----------------------- | ----------------------------------- |
| Archivo, condensed caps | Campaign and page titles only       |
| Archivo                 | Everything in the interface         |
| Source Serif 4          | Reading: descriptions, codex, notes |
| IBM Plex Mono           | Dice and figures                    |

Six sizes, in `rem` so browser zoom and text settings work: 13, 15, 17, 22, 32 and 56 px.

### Shape and motion

- Spacing in steps of 4 px. Corners of 2 px, structural lines of 2 px, no shadows.
- Texture appears only in artwork.
- Hovering changes the surface, focus is a 2 px ring in the text color, and a disabled control says why.
- Motion lasts 120 to 180 ms and stops when the system asks for reduced motion.

### Layout

| Width            | Navigation         |
| ---------------- | ------------------ |
| 1100 px and more | Full sidebar       |
| 720 to 1099 px   | Narrow sidebar     |
| Under 720 px     | Top bar and drawer |

The desktop window can be 480 px wide, so all three apply there too.

### Only what works is shown

A navigation item or dashboard section appears when its feature works. There are no placeholders or "coming soon" items.

## Details settled in 1B.2

- **A busy or disabled button keeps keyboard focus.** It uses `aria-disabled` and ignores presses. With the `disabled` attribute, the browser drops focus and a person loses their place.
- **Focus moves to the page title after navigation,** and the document title changes. Opening the app moves nothing.
- **Only the content area scrolls,** so the navigation stays in reach. On macOS, a scrolling page also showed through the window's title bar.
- **The theme and the collapsed sidebar are kept in `localStorage`,** not in a campaign or the planned device database. They aren't campaign data, and the theme is needed before the first paint. If storage is blocked, the theme still changes and Settings says it will reset.
- **Colors change at once, without a fade.** macOS pauses animations in a covered window, which left text in the old theme's colors on the new background.
- **The desktop title bar follows the theme.** This adds one Tauri permission, `core:window:allow-set-theme`.
- **`/design` and `/spikes/rendering` are linked from Settings,** not from the main navigation.

## Accessibility

The target is WCAG 2.2 AA. A test reads the values from `theme.css` and fails if a listed pair of text and surface is under 4.5:1, or a control outline or focus ring is under 3:1. **It covers the listed pairs, not every combination a screen could make.** axe-core checks every page in both themes and every layout, in three browsers. It finds only part of the possible problems: screen readers are still checked by hand.

## Consequences

- No component framework or new font is needed.
- A new color needs a role, a value in both themes and an entry in the contrast test.
- Two themes mean every screen is checked twice.
