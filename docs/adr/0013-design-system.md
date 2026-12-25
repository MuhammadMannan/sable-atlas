# 0013: Design system

Status: accepted, 2026-12-25. The tokens, both themes and the preview page at `/design` are built in `packages/ui`. **Not built yet:** the controls, the new shell, choosing a theme and campaign covers. They follow in Phase 1B ([plan](../phase-1-plan.md)).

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

## Accessibility

The target is WCAG 2.2 AA. A test reads the values from `theme.css` and fails if a listed pair of text and surface is under 4.5:1, or a control outline or focus ring is under 3:1. **It covers the listed pairs, not every combination a screen could make.** Automated checks of real screens start with the shell.

## Consequences

- No component framework or new font is needed.
- A new color needs a role, a value in both themes and an entry in the contrast test.
- Two themes mean every screen is checked twice.
