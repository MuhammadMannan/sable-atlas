# Architecture

Sable Atlas is a modular monolith: one React app and one TypeScript domain core, run by a browser or by a thin Tauri shell.

```text
        apps/client (React, shared by web and desktop)
          │ uses              │ uses             │ implements
     packages/ui        packages/core  ◄──  PlatformPort
     (tokens)           (domain)            ├─ web
                                            └─ desktop ──IPC──► apps/desktop (Rust)
```

## Rules enforced by lint

- `packages/core` imports nothing outside itself. Its TypeScript config has no DOM types, so browser APIs don't compile.
- `packages/ui` knows nothing about the domain.
- Only `apps/client/src/platform` imports Tauri.
- Only the map renderer imports PixiJS. Today that is the rendering spike.

## What exists now

| Part                                                   | State                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| App shell, routing, per-view error handling            | Built                                                                                                               |
| Design tokens                                          | Built                                                                                                               |
| Platform detection, validated at the native boundary   | Built                                                                                                               |
| PixiJS rendering spike                                 | Throwaway                                                                                                           |
| Records, change history and an in-memory store         | Built in `packages/core/src/storage`. Nothing in the app uses them yet                                              |
| IndexedDB store and its migrations                     | Built in `apps/client/src/platform/indexeddb`. Nothing in the app uses it yet                                       |
| SQLite store, its migrations and desktop cleanup       | Built in `apps/client/src/platform/sqlite` and `apps/desktop/src-tauri/src/storage`. Nothing in the app uses it yet |
| Permissions, archives, maps, sessions, rulesets and AI | Documented only, in the [ADRs](adr/README.md)                                                                       |

Folders for later parts are added when their phase starts.

## Web hosting

`apps/client/dist` is a static site. The server must return `index.html` for unknown paths and should send the Content Security Policy found in `apps/client/vite.config.ts`.
