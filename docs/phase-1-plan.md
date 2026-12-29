# Phase 1 plan

This plan details Phase 1 of the [roadmap](roadmap.md), which stays authoritative for scope and order. **PRs 2 to 5 add the core records, change history, the in-memory, IndexedDB and SQLite stores, and the permission gateway. Nothing in the app uses these parts yet. Phase 1B has started: the design tokens, first controls, app shell, campaign catalog and safe opening are built.** The decisions behind it are in the [ADRs](adr/README.md), mainly 0003, 0004 and 0011 to 0014.

## First usable slice

On web and desktop, a person can:

1. Create a campaign, a town and an NPC.
2. Upload a map image and attach the map to the town.
3. Place the NPC's token on the map and move it.
4. Select the token by mouse or keyboard, and open the NPC's entry.
5. Close the app, reopen it and find everything intact.

## Records

| Record        | In Phase 1                                                                             |
| ------------- | -------------------------------------------------------------------------------------- |
| Campaign      | Name, description, built-in cover, and an optional ruleset label, not used yet         |
| Member        | A local name, so content can be shared with one player                                 |
| Wiki entry    | Town, NPC, location, faction, item or general: one shape with a category               |
| Note, session | Text, date and links                                                                   |
| Map           | Name and one static image                                                              |
| Scene         | Token positions. Each new map gets one; there is no screen for managing several scenes |

Relationships are parts of the record they start from, so each has its own audience. NPCs have no game statistics until Phase 4.

## Not in Phase 1

Map editor, PixiJS engine, grids, drawing, layers, fog, lighting, generated maps, rulesets, dice, combat, chat, networking, synchronization, AI, rich-text editing, archive merging and custom record types.

## Pull requests

| PR  | Scope                                                                       | Needs   | Done when                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | --------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | These documents                                                             | –       | The wording is approved                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2   | Core records, change history, in-memory store, storage suite                | 1       | Local commits with a stale target change nothing. Every two-device, received-change, retry and permanent-deletion test in ADR 0011 that applies to a database in memory passes, including a conflict kept, resolved and edited again, the refusal of any resolution that misses a current version, a generic rejection of erased command IDs, and a history that still detects and resolves conflicts after permanent deletion |
| 3   | IndexedDB store and migrations                                              | 2       | The storage suite passes in three browsers                                                                                                                                                                                                                                                                                                                                                                                     |
| 4   | SQLite store, migrations and desktop test build                             | 2       | The storage suite, kill and restart tests pass on macOS, Windows and Linux, and the desktop erasure procedure in ADR 0011 passes with active readers, a blocked checkpoint and a stop after each step                                                                                                                                                                                                                          |
| 5   | Gateway, command policies and viewer reader                                 | 2       | Every unauthorized read and write is refused, including a retry after losing access; reused and erased command IDs give the same answer                                                                                                                                                                                                                                                                                        |
| 6   | Link format, index and filtering                                            | 5       | Every test in ADR 0012 that needs no screen passes                                                                                                                                                                                                                                                                                                                                                                             |
| 7   | **Phase 1B:** design system, shell, create and open campaigns, dashboard    | 3, 4, 5 | Every step in the Phase 1B table below is merged. A campaign survives a restart on both platforms                                                                                                                                                                                                                                                                                                                              |
| 8   | Town and NPC entries                                                        | 6, 7    | Entries can be created, edited and linked; a stale edit loses nothing; the link warning uses the approved wording                                                                                                                                                                                                                                                                                                              |
| 9   | Image assets, thumbnails and the static map, attached to a town             | 8       | A map displays after a restart; unsafe or oversized files are refused                                                                                                                                                                                                                                                                                                                                                          |
| 10  | Scene and tokens. **Slice complete**                                        | 9       | Every step of the first usable slice passes; the map is unchanged by its scene                                                                                                                                                                                                                                                                                                                                                 |
| 11  | Backup, restore, recovery, removing from the library and permanent deletion | 10      | A damaged campaign is restored; a campaign that opens as `inconsistent` can be recovered; erased content is gone from every place listed in ADR 0011; the screen shows pending and incomplete deletions and never calls them deleted; an earlier backup is unchanged, and the confirmation says so                                                                                                                             |
| 12  | Search and backlinks                                                        | 10      | Results, suggestions and counts match each viewer's access; erased records leave the index                                                                                                                                                                                                                                                                                                                                     |
| 13  | Notes, journals and sessions                                                | 10      | They can be created, dated and linked                                                                                                                                                                                                                                                                                                                                                                                          |
| 14  | Audience controls and "Preview as player"                                   | 10      | The preview matches the reader; writes from it are refused; widening an audience shows the link warning                                                                                                                                                                                                                                                                                                                        |
| 15  | `.sable` export and import                                                  | 11, 14  | A full round trip loses nothing; a player export contains no planted secret, member or role, and can't be imported; full exports carry no permanently deleted content                                                                                                                                                                                                                                                          |
| 16  | Alpha hardening                                                             | 11–15   | The release checklist is reviewed and the desktop testing limitation is reassessed                                                                                                                                                                                                                                                                                                                                             |

### Phase 1B

Plan PR 7 is split into eleven pull requests. It comes before link filtering (PR 6), so **it is for the DM only. Players still can't read a real campaign until links are filtered.**

| Step    | Scope                                                                                               | Needs       | Done when                                                                                                                               |
| ------- | --------------------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 1B.1    | Design system and identity ADRs, tokens, both themes, preview page                                  | –           | Contrast is tested; the wording is approved                                                                                             |
| 1B.2    | Controls, navigation, settings, empty library, automated accessibility checks                       | 1B.1        | Works by keyboard at three widths, with no dead links                                                                                   |
| 1B.3a   | Browser backup before a migration, and restoring from it                                            | 1B.1        | Every failed step or killed browser leaves the original unchanged; an incomplete backup is never used; one layout is released           |
| 1B.3b-1 | Device database at layout 1, installation ID, change counter, startup rule, locks, damage detection | 1B.3a       | Copies and tabs starting together share one ID and no number; a kill never leaves an unfinished database in use; damage changes nothing |
| 1B.3b-2 | Catalog, update markers and lock, read-only inspection, repair, rebuild                             | 1B.3b-1     | A crash at every step repairs itself; a rebuild matches the original; looking creates and migrates nothing                              |
| 1B.3b-3 | Recovery of a damaged device database, with a report                                                | 1B.3b-2     | A failure at every step leaves the original unchanged; it never runs while another copy is open; the report matches what was lost       |
| 1B.4a   | Opening that never creates, a complete new campaign in one change, checks in both directions, notes | 1B.3b-3     | An unknown ID leaves nothing; a half-saved new campaign is finished only if that is certain; a deletion is never taken for damage       |
| 1B.4b   | One trusted module that opens campaigns and gives out sessions, for the DM only                     | 1B.4a       | A lost device database reconnects the DM; nothing is saved in a window after `inconsistent`; no screen can import a store               |
| 1B.5    | Library, creation, built-in covers, archiving, warnings, every opening error                        | 1B.2, 1B.4b | A campaign survives a restart on web and desktop; archiving can be undone                                                               |
| 1B.6    | Dashboard: cover, overview, editing                                                                 | 1B.5        | A stale edit loses nothing                                                                                                              |
| 1B.7    | "Go to…" palette, accessibility and narrow windows                                                  | 1B.6        | The manual checklist is reported for each system                                                                                        |

**Before 1B.4: a fix for half saves in Firefox.** Closing a page at any write saves a change completely or not at all, and a campaign that differs from its history is repaired only if that is certain. Interrupted migrations in Firefox aren't safe yet, which blocks any second IndexedDB layout ([ADR 0003](adr/0003-local-storage.md)).

Recent activity, sessions, party and quick access join the dashboard when their features exist. The decisions are in ADRs [0013](adr/0013-design-system.md) and [0014](adr/0014-campaign-identity-and-catalog.md).

### Order

- PRs 3, 4 and 5 can be built in parallel. PR 6 can overlap 3 and 4 once 5 is merged.
- PRs 11–14 can be built in parallel but merge one at a time, because several change the same screens.
- **Every PR adds denial and leakage tests for what it introduces.**
- **Synchronization isn't built in Phase 1.** `receive` is a storage operation that only tests call.
- The storage layer supports resolving conflicts from PR 2. A screen for it arrives with synchronization, since one device can't create such a conflict.
- Campaigns made before PR 16 are test data and may not open later. From the alpha on, every stored version must migrate.

## Testing

| Area                                                   | Automated in CI                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Domain, permissions and links                          | Unit tests with the in-memory store                                                                         |
| Storage, transactions, conflicts, retries and deletion | One suite: in memory, IndexedDB in three browsers, SQLite in the real desktop app                           |
| Migration and recovery                                 | Saved example databases, failures midway, and killing the desktop app during a write                        |
| Unauthorized access                                    | Every command and role, plus reads, search, relationships, exports and event feeds                          |
| Leakage                                                | The same campaign with and without secrets must look identical to players                                   |
| Interface                                              | The full slice in three browsers. Desktop is a manual checklist for now ([ADR 0008](adr/0008-toolchain.md)) |

## Risks

| Risk                                                       | Response                                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A browser deletes stored data                              | Ask for persistent storage, show whether it was granted, and remind people to export                       |
| Large images are slow between Rust and the webview         | Use binary transfer, limit file size, and measure in PR 9                                                  |
| History keeps growing                                      | Keep file contents out of it, and measure before the alpha                                                 |
| Search in memory slows down                                | Test with 5,000 records in PR 12                                                                           |
| Another program keeps the database open and blocks erasure | Show the deletion as incomplete, say why, and try again                                                    |
| A secret is typed in a shared section                      | DM only by default, visible audience labels, link warnings and the player preview. The app can't detect it |
