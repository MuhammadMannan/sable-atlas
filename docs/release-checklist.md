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

- [ ] **Gate: no second IndexedDB layout is released until backup-before-migration is implemented and tested in the browser** ([ADR 0003](adr/0003-local-storage.md)). The backup and its tests are in `backup.ts` beside `apps/client/src/platform/indexeddb/database.ts`. Check that they are merged and pass in all three browsers, that a test covers the real new layout, and that nothing opens a database without `openDatabase`. The same gate covers the device database in [ADR 0014](adr/0014-campaign-identity-and-catalog.md)
- [ ] **Gate: no second production IndexedDB layout is released until interrupted upgrades are safe and recoverable in Firefox.** Firefox can keep a half-finished upgrade if the page closes ([ADR 0003](adr/0003-local-storage.md), "Half saves in Firefox"). This is separate from the backup gate above, and applies to the campaign and the device database. Check that tests close the page at every step of the real migration
- [ ] **Gate: no second device database layout on either platform** until desktop has a merged and tested backup and migration for it, the real migration passes on databases saved by layout 1, every step has failure and kill tests, and it is approved separately ([ADR 0014](adr/0014-campaign-identity-and-catalog.md))
- [ ] **Gate: the SQLite and IndexedDB stores are reached only through the permission gateway.** No screen or connection holds a store, and the gateway tests pass over every store ([ADR 0004](adr/0004-visibility-and-authorization.md))
- [ ] **Gate: no player reads a real campaign, in the app or an export, before links to hidden records are filtered** ([ADR 0012](adr/0012-text-and-links.md))
- [ ] **Gate: nothing claims that permanent deletion removes every recoverable copy** until backup retention and permanent erasure from backups are implemented and tested. Check the app, the site and the documentation. Backups made before a migration, on desktop or in the browser, may still contain deleted content ([ADR 0011](adr/0011-change-history.md))
- [ ] Sudden power loss while saving is tested on real hardware, or listed as untested
- [ ] The time to open a large campaign is measured, or listed as unmeasured
- [ ] No released layout was edited, in `migrations`, `deviceMigrations` or `layout.rs`. Changes are added as a new layout

## Builds

- [ ] Windows: drawing checks pass in CI, and speed is tested on a real PC
- [ ] Linux: drawing checks pass, or the build is labeled experimental
- [ ] macOS: signed and notarized with a Developer ID
- [ ] Windows: signed
- [ ] The build doesn't enable the `spike` or `storage-test` feature, and the rendering spike page is removed
- [ ] Dependency advisories in [SECURITY.md](../SECURITY.md) are reviewed again
- [ ] Keyboard and screen reader checks are done by hand
- [ ] Desktop interface: the manual checklist is done on each system. Before the Phase 7 release, these tests are automated
