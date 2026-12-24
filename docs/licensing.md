# Licensing

Copyright (C) 2026 Muhammad Mannan and Sable Atlas contributors. Contributors keep the copyright to their own work.

This page explains the project's position. It isn't legal advice.

| Material                             | License                                                      |
| ------------------------------------ | ------------------------------------------------------------ |
| Sable Atlas source code              | `AGPL-3.0-only`                                              |
| Campaigns, maps and notes you create | Yours. The software license doesn't apply to them            |
| Files you import                     | Whatever license they already had. Importing changes nothing |
| Bundled fonts                        | `OFL-1.1`: Archivo, Source Serif 4, IBM Plex Mono            |
| Bundled game rules (none yet)        | Kept in their own directory with their own license           |

## Network use

People who use a modified version over a network must be offered its source code. The app shows a "Source code" link for this reason. **If you run a modified version, point that link at your source** in `packages/core/src/product.ts`.

## Dependencies

`npm run licenses` fails on any dependency whose license isn't on the reviewed list in `scripts/check-licenses.mjs`. Licenses such as GPL-2.0-only, SSPL, BUSL and non-commercial terms aren't accepted.

That check covers license names only. **Sharing a build also requires notices that the project doesn't generate yet.** The [release checklist](release-checklist.md) lists what is missing.

## Game content

- D&D support may use only SRD 5.1 (2014) and SRD 5.2.1 (2024), under CC-BY-4.0 with the required attribution. No other D&D text, art, logos or settings may be added.
- Pathfinder 2e content needs a review of the ORC License before any is added.
- Community packs must state their license, author and source.
