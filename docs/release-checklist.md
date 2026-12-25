# Release checklist

**The current build isn't ready to distribute.** Publishing the source code is fine. Sharing an app, installer or hosted site isn't, until every item here is done. This applies to preview builds too.

This list is the project's working understanding, not legal advice.

## Third-party notices

`npm run licenses` only checks that license names are on a reviewed list. **It doesn't create notices or prove that obligations are met.** Today's web and desktop builds contain no third-party notices.

- [ ] Generate a notices file from the exact npm and Rust packages in the build, and include it in the desktop app and the web site
- [ ] Add an in-app page that shows it
- [ ] Review packages that the generator can't resolve

| License             | In the build today                                                       | What to include                                                                                                          |
| ------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| OFL-1.1             | Archivo, Source Serif 4, IBM Plex Mono                                   | Copyright and full license with the fonts. Don't sell the fonts alone. Respect reserved font names if a font is modified |
| MIT, ISC, BSD, Zlib | React, PixiJS, TanStack Router and many others                           | Copyright and license text. BSD-3-Clause also bars using names to endorse                                                |
| Apache-2.0          | Tauri and many Rust crates                                               | License text, any `NOTICE` file, and a statement of changes to modified files                                            |
| MPL-2.0             | `cssparser`, `cssparser-macros`, `dtoa-short`, `option-ext`, `selectors` | License text, and where to get the source of those exact versions. Publish changes to their files                        |
| Unicode-3.0         | ICU crates                                                               | Copyright and license text                                                                                               |

Regenerate this table for each release. It was checked against the macOS build on 2026-12-24.

## Our own license

- [ ] Include the AGPL text in the app and the web site
- [ ] Point "Source code" at the exact version being shared, not only the repository
- [ ] Stop the macOS installer from asking people to accept the AGPL. The license doesn't require acceptance to run the software
- [ ] Include attribution for any bundled game content

## Stored data

- [ ] **Gate: no second IndexedDB layout is released until backup-before-migration is implemented and tested in the browser** ([ADR 0003](adr/0003-local-storage.md)). Check that `migrations` in `apps/client/src/platform/indexeddb/database.ts` still has one entry, or that the backup and its tests exist
- [ ] No released layout was edited, in `migrations` or in `layout.rs`. Changes are added as a new layout

## Builds

- [ ] Windows: drawing checks pass in CI, and speed is tested on a real PC
- [ ] Linux: drawing checks pass, or the build is labeled experimental
- [ ] macOS: signed and notarized with a Developer ID
- [ ] Windows: signed
- [ ] The build doesn't enable the `spike` or `storage-test` feature, and the rendering spike page is removed
- [ ] Dependency advisories in [SECURITY.md](../SECURITY.md) are reviewed again
- [ ] Keyboard and screen reader checks are done by hand
- [ ] Desktop interface: the manual checklist is done on each system. Before the Phase 7 release, these tests are automated
