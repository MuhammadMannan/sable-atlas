# Sable Atlas

**Your campaign. Your data. Your rules.**

Sable Atlas is an open-source, offline-first campaign manager and virtual tabletop for tabletop roleplaying games. It is being built for the web and the desktop from one codebase.

> **Status: foundation.** The app shell runs in a browser and on the desktop. It can't store campaigns yet. Builds aren't ready to share: see the [release checklist](docs/release-checklist.md). Plans are in the [roadmap](docs/roadmap.md).

## Run it

You need Node 26, the tested version. Node 22.22.2 or later in the 22 series, or 24.15 or later in the 24 series, should also work. The desktop app also needs [Rust](https://rustup.rs) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your system.

```bash
npm ci
npm run dev            # web, at http://localhost:5173
npm run dev:desktop    # desktop
```

## Check it

```bash
npm run check                         # format, lint, types, unit tests, licenses
npx playwright install                # once
npm run test:e2e                      # Chromium, Firefox and WebKit
npm run build:desktop                 # local test build, not for sharing
```

## Find your way around

| Path            | Contents                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------- |
| `apps/client`   | The React app, shared by web and desktop                                                     |
| `apps/desktop`  | The Tauri shell                                                                              |
| `packages/core` | Domain logic, with no dependencies, browser APIs or native code                              |
| `packages/ui`   | Design tokens and components                                                                 |
| `docs`          | [Architecture](docs/architecture.md), [decisions](docs/adr/), [licensing](docs/licensing.md) |

## License

Copyright (C) 2026 Muhammad Mannan and Sable Atlas contributors

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License, version 3 only, as published by the Free Software Foundation. It comes without any warranty. See [LICENSE](LICENSE) for the full terms.

That license doesn't cover campaigns you create or files you import: those stay yours. See [licensing](docs/licensing.md).
