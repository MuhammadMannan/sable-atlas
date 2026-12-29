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

| Part                                                  | State                                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| App shell, routing, per-view error handling           | Built                                                                                                               |
| Design tokens, dark and light themes                  | Built in `packages/ui` ([ADR 0013](adr/0013-design-system.md)). The theme is chosen in Settings                     |
| Platform detection, validated at the native boundary  | Built                                                                                                               |
| PixiJS rendering spike                                | Throwaway                                                                                                           |
| Records, change history and an in-memory store        | Built in `packages/core/src/storage`. Nothing in the app uses them yet                                              |
| IndexedDB store, its migrations and their backups     | Built in `apps/client/src/platform/indexeddb`. Nothing in the app uses it yet                                       |
| SQLite store, its migrations and desktop cleanup      | Built in `apps/client/src/platform/sqlite` and `apps/desktop/src-tauri/src/storage`. Nothing in the app uses it yet |
| Permission gateway, commands and viewer reader        | Built in `packages/core/src/gateway`. Nothing in the app uses it yet                                                |
| Device database, installation ID and change counter   | Built beside each store. Nothing in the app uses it yet ([ADR 0014](adr/0014-campaign-identity-and-catalog.md))     |
| Campaign catalog and opening, with repair and rebuild | Built. Nothing in the app uses it yet ([ADR 0014](adr/0014-campaign-identity-and-catalog.md))                       |
| Recovery of a damaged device database                 | Built. Nothing in the app uses it yet ([ADR 0014](adr/0014-campaign-identity-and-catalog.md))                       |
| Campaign identity and archiving                       | Documented only ([ADR 0014](adr/0014-campaign-identity-and-catalog.md))                                             |
| Archives, maps, sessions, rulesets and AI             | Documented only, in the [ADRs](adr/README.md)                                                                       |

Folders for later parts are added when their phase starts.

## Rules for campaign data

- **Screens never hold a store.** The app opens the store, creates one gateway for it, and gives screens a session ([ADR 0004](adr/0004-visibility-and-authorization.md)).
- **Neither store may be connected to a user-facing feature before the permission gateway is implemented and verified.** The gateway is built and tested over both stores. The step that connects them must go through it.
- Players must not read a real campaign before links to hidden records are filtered ([ADR 0012](adr/0012-text-and-links.md)).

## Web hosting

`apps/client/dist` is a static site. The server must return `index.html` for unknown paths and should send the Content Security Policy found in `apps/client/vite.config.ts`.
