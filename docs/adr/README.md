# Architecture decision records

Each record covers one decision that would be costly to reverse. To change one, add a new record that supersedes it.

| ADR                                              | Decision                               | Status                                                                                    |
| ------------------------------------------------ | -------------------------------------- | ----------------------------------------------------------------------------------------- |
| [0001](0001-modular-monolith.md)                 | Modular monolith, shared core          | Accepted                                                                                  |
| [0002](0002-licensing-and-contributions.md)      | AGPL-3.0-only and DCO                  | Accepted                                                                                  |
| [0003](0003-local-storage.md)                    | Local storage and portable archives    | Accepted; the contracts and IndexedDB are built; SQLite, assets and archives aren't       |
| [0004](0004-visibility-and-authorization.md)     | Part-level visibility, runtime checks  | Accepted, documented only                                                                 |
| [0005](0005-session-authority-and-networking.md) | One authority per session              | Accepted, documented only; LAN transport experimental                                     |
| [0006](0006-desktop-shell-and-map-renderer.md)   | Tauri 2 and PixiJS                     | Accepted; drawing passes in CI on all three desktops, Windows and Linux speed untested    |
| [0007](0007-map-document.md)                     | Versioned map document                 | Provisional, documented only                                                              |
| [0008](0008-toolchain.md)                        | npm workspaces, TypeScript 6           | Accepted                                                                                  |
| [0009](0009-ruleset-adapters.md)                 | Ruleset adapters                       | Accepted, documented only                                                                 |
| [0010](0010-ai-providers.md)                     | AI providers and retrieval             | Accepted, documented only                                                                 |
| [0011](0011-change-history.md)                   | Change history, conflicts and deletion | Accepted; built in memory and IndexedDB, except desktop cleanup, assets, links and search |
| [0012](0012-text-and-links.md)                   | Markdown text and internal links       | Accepted, documented only                                                                 |

"Documented only" means no code exists for it yet.
