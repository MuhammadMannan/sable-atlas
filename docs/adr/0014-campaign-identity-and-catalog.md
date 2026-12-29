# 0014: Campaign identity and the campaign catalog

Status: accepted, 2026-12-25. **The device database, the campaign catalog and recovery (Phase 1B.3b), and safe opening (Phase 1B.4a) are built, but nothing in the app uses them yet.** Archiving and everything else here are documented only ([plan](../phase-1-plan.md)).

## Context

Campaigns must work without an account and move between computers. Two questions follow: who is the DM after a move, and how does the app list campaigns without opening every database?

## Decision

- **Identity belongs to the campaign.** A person is a member of a campaign, and their role is stored in it.
- **The campaign database is authoritative.** The catalog is an index that can be thrown away and rebuilt.

## Identity

- Each campaign gets its own random ID for its DM. It is the member record's ID from [ADR 0004](0004-visibility-and-authorization.md), so the gateway doesn't change.
- A device remembers which member it is in each campaign. That note gives no rights: the gateway reads the role from the campaign every time.
- **The installation ID never grants access.** It is the `replicaId` of [ADR 0011](0011-change-history.md) and only records where a change was made.
- There is no app-wide user ID. It would be lost on reinstalling, and it would link a person's campaigns to each other in exports.

| Situation                                        | Result                                                                                                    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Full export imported on another computer         | A new campaign ID and a fresh history. Member and record IDs stay, so roles, sharing and links still work |
| Both copies are used afterwards                  | Two separate campaigns. Nothing merges by itself                                                          |
| The device's note is lost, and there is one DM   | The device becomes that DM again                                                                          |
| The device's note is lost, and there are several | The app asks which one                                                                                    |
| Reinstalled, and the campaign files are gone     | Only an export or a system backup helps. The app can't recover them                                       |

**Without accounts, the app can't prove who someone is. Anyone who has a full export or the campaign's files can act as its DM.** The export screen must say so. A member ID isn't a secret and must never be accepted as proof from a connection: remote players need the pairing in [ADR 0005](0005-session-authority-and-networking.md).

## Three kinds of copy

|                   | Full DM backup                  | Player export                                       | Editable player copy              |
| ----------------- | ------------------------------- | --------------------------------------------------- | --------------------------------- |
| Status            | Planned for Phase 1             | Planned for Phase 1                                 | Not planned. Needs its own ADR    |
| Contains          | Everything in the live campaign | What the chosen player, or the whole party, may see | Undecided                         |
| Members and roles | Yes                             | **None**                                            | Undecided                         |
| Can be imported   | Yes, as a campaign              | **No. It opens for reading only**                   | Undecided                         |
| Whoever holds it  | Can act as DM                   | Can read what is in it                              | Undecided                         |
| `exportProfile`   | `gm-full`                       | `player-read-only`                                  | None. An unknown value is refused |

**A player export is safe because of what is left out, not because of its label.** Anyone can edit a file's manifest.

- It is built only from what the viewer-specific reader returns, never by removing things from a full export.
- It has no member records, roles, audiences, drafts, authors, revisions, dates of edits, change history or hidden records, and no count or gap that shows something was left out. Links are filtered as in [ADR 0012](0012-text-and-links.md).
- It includes only the assets that its visible sections use.
- An export for the whole party leaves out sections shared with only some people.
- **Import accepts only `gm-full`, and only with a valid campaign record and at least one DM.** It never adds a missing DM. A player export relabeled as `gm-full` is therefore refused.
- Someone could still build a campaign by hand from a player export. It would hold only what they could already read, so it gives access to nothing.
- Opening a player export never creates a campaign, a catalog entry or a DM session.

Link filtering (plan PR 6) must exist before the first player export.

Required tests: a planted secret, role, member ID and hidden record ID appear nowhere in a player export, including its manifest and file names. The export is identical with and without extra secrets, apart from its date. Importing one is refused, also after its label is changed.

## The device database

One small database on each device, separate from every campaign:

| Data                                                                                    | If it is lost                                  |
| --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Catalog: campaign ID, name, cover, last opened, and the revision these were copied from | Rebuilt from the campaigns, except last opened |
| Archived state                                                                          | Lost. The campaign returns to the main list    |
| Which member this device is in each campaign                                            | Recovered as described above                   |
| Installation ID and change counter                                                      | Both are replaced, so no pair is used twice    |

On desktop it is a small SQLite file owned by Rust. In the browser it is its own IndexedDB database. It is reached only through one trusted module, never by a screen or a player's connection. **The code is in `device.rs` and in `device.ts` beside each store.**

Both platforms have the same four tables at layout 1:

| Table          | Contents                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------ |
| `installation` | One row: the installation ID and the last number used                                                              |
| `catalog`      | Campaign ID, state (`creating`, `check` or `ready`), name, cover, and the revisions they were copied from          |
| `notes`        | Campaign ID, which member this device is, and when it was last opened                                              |
| `archived`     | Campaign ID, member and date. An empty member means the whole installation, until members can be told apart safely |

`archived` isn't used so far. A note is read and saved only while holding its campaign's update lock, and stays when the campaign leaves the catalog.

### Which database is current

Each copy of the database has a number. **The current one is the highest number that has a completion marker.**

|          | Desktop                        | Browser                                  |
| -------- | ------------------------------ | ---------------------------------------- |
| Database | `device/device-1/device.db`    | `sable-device-1`                         |
| Marker   | Empty file `device-1/complete` | Empty database `sable-device-1-complete` |

- The marker is separate, so it survives damage to the database.
- **A copy without a marker is never used**, and its number is never used again.
- **If the current copy is damaged or missing, the app says so. It never falls back to a lower number**, because older data would then silently replace newer data.
- Nothing is renamed, replaced or deleted, not even an unfinished copy. After a power cut, a copy without a marker could be one that was in use, so deleting it could destroy the only notes left.
- If the list of copies can't be read, opening fails. It doesn't guess that there are none.

### Making a database current

The first database and a recovered one are made in the same order, while holding the setup lock:

| Step           | Desktop                                                                                                                          | Browser                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1. Build       | A new folder with the next number. Tables, ID and layout version in one transaction with `synchronous=FULL`                      | A new database with the next number. The browser creates its stores in one transaction                                          |
| 2. Commit      | The commit returns                                                                                                               | The ID and any recovered rows are saved in a transaction that asks for `durability: 'strict'`. Only its `complete` event counts |
| 3. Close       | Closing moves the log into the database. If the log isn't gone or empty, creation fails                                          | The connection closes                                                                                                           |
| 4. Verify      | Reopened as an existing file: `integrity_check`, layout, tables, and the same ID. Closed again                                   | Reopened as an existing database: stores, one valid row, and the same ID. Closed again                                          |
| 5. Synchronize | The database file, its folder, the folder above and the app's data folder                                                        | Not available to web pages                                                                                                      |
| 6. Mark        | The marker is created with "only if it doesn't exist", which is one atomic step. Then the marker and its folder are synchronized | The marker database is created, then a second strict transaction asks for it to be flushed                                      |

| Stopped                            | At the next start                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| Before step 6                      | There is no marker, so the copy is ignored. Nobody was ever given its ID                   |
| While the marker is being created  | It exists or it doesn't. Its content doesn't matter, and the database was already finished |
| After the marker, before the reply | The copy is current and is opened normally                                                 |

**What this guarantees:** if the app or browser is killed, the database is either complete and current or not used at all. The tests kill both at these points.

**What it doesn't:**

- **Sudden power loss isn't tested.** On macOS and Linux the order above should hold, if the disk really writes what it confirms. Windows has no call for synchronizing a folder, so there the app relies on NTFS keeping its own records in order.
- **Browsers treat strict durability as a request.** After a power cut, a marker could be missing although its database was used. The app would then make a new database, and the notes in the old one would stay on disk but unused. An unfinished database would still not be chosen, unless the browser kept the marker but lost earlier, confirmed data. Verification at the next start would then report damage.

### Locks

The first three locks are always taken in this order. The two for campaigns are explained below the table. On desktop they are locks on empty files that are never deleted. In the browser they are Web Locks.

| Lock                | Kind                                              | Taken                                                                            | Released                                                     | If someone else has it                                                              |
| ------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| **Setup**           | Exclusive                                         | Before looking for the database                                                  | Once it is open, or refused. Recovery keeps it until the end | Wait up to 5 seconds, then report `busy`                                            |
| **Lifetime**        | Shared                                            | Before the setup lock is released                                                | When the database closes                                     | Report `being-recovered` at once                                                    |
| **Recovery**        | The lifetime lock, exclusive                      | After the setup lock, with the app's own database closed                         | When recovery ends                                           | Refuse at once, and ask for other windows to be closed                              |
| **Campaign update** | Exclusive, one per campaign, in the device folder | Before a marker is saved in the catalog, and while an opened campaign is checked | After the new details are copied                             | An edit waits up to 5 seconds, then is refused. Repair skips it                     |
| **Open campaign**   | Exclusive, `campaign.lock`, desktop only          | When a campaign opens ([ADR 0003](0003-local-storage.md))                        | When it closes                                               | Opening tries for up to a second, then reports `in-use`. Looking reports it at once |

**Opening a campaign takes the open campaign lock first, then the update lock.** The update lock leaves a file on desktop, so taking it first would leave one for every unknown ID. **Creating and changing a campaign use the same order.** Only list repair looks at a campaign while it holds the update lock, and it never waits: it tries `campaign.lock` once and reports `in-use`. Opening waits for `campaign.lock` only while it holds nothing. So no two windows can wait for each other. Whoever can't get the update lock within 5 seconds closes what it opened and reports `busy`. The desktop tests stop one copy of the app while it holds a lock and run another against it, for each of these pairs. **No lock file is ever deleted,** because two processes could then each lock a file of their own.

| Situation                  | What happens                                                                                                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Normal start**           | Setup, lifetime, find or create, check, release setup. The lifetime lock stays                                                                                                                |
| **Several start together** | One gets the setup lock and creates the database. The others wait, then find it, so all share one ID                                                                                          |
| **Campaign update**        | With the campaign open: campaign update lock, save the marker, save the campaign, copy the details, clear the marker, release. The same goes for creating one, once its empty database exists |
| **Recovery**               | Setup, then the exclusive lifetime lock. While it runs, nothing else can start, and it can't begin while anything has the database open                                                       |
| **The process dies**       | The system or browser frees its locks. Windows may take a moment, which the wait for the setup lock covers. Catalog markers and the completion marker say what was unfinished                 |
| **Locks don't work**       | On a disk without file locks, or a page without HTTPS or localhost, the database isn't opened                                                                                                 |

- **Several copies of the desktop app may run at once.** They share this database, but only one can open a given campaign.
- In the browser, closing resolves only after the lock is free, because browsers release it a moment later.
- A migration also needs the exclusive lifetime lock. Desktop has no migration for this database.

### Damaged databases

**Opening checks before anything can write, and refuses without changing the database or its log.**

SQLite normally tidies up when the last connection closes: it moves the log (`-wal`) into the database and deletes the log. On a damaged database that would change both files and could destroy the only good copy of recent changes. Therefore:

1. A missing file is reported before SQLite could create one. The file is opened without permission to create it.
2. `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE` is switched on right after opening, before the first read.
3. The layout version, `PRAGMA integrity_check`, the tables and the installation row are read.
4. Only if all are fine are the write settings applied and normal closing switched back on.

SQLite may still create an empty log or change the shared-memory file (`-shm`). That file only indexes the log and is rebuilt from it. A test compares every other file byte by byte.

In the browser, an error that means its own files can't be read is reported as damage too. It may pass. Recovery looks again first, and refuses if the database is fine by then.

### Recovering a damaged database

**Recovery runs only when someone asks for it, never at a start.** The rules are in `recoverDevice` in `packages/core/src/device/recovery.ts`, the same for both platforms. The platforms hold the locks, read what is left, and build the new database.

1. Hold the setup lock and the exclusive lifetime lock, with the app's own database closed. Both are kept until the end.
2. Check the current database again. If it isn't damaged, or has another layout, refuse.
3. **Desktop:** copy `device.db`, `device.db-wal` and, if there is one, `device.db-journal` byte by byte into the folder with the next number, as `damaged-copy`. SQLite isn't used for this, because it could change the original. The `-shm` file isn't copied: a copy could be out of date, and SQLite rebuilds it. The originals and the copies are then read again and compared. If they differ, another program is writing, so recovery stops.
4. Read every row that is still readable. **SQLite opens only the copies.** It stops at a damaged page, so a table is then read in small ranges from both sides, which reaches everything around the damaged pages. The browser gives no access to its files, so there each store is read in read-only transactions, row by row if reading it whole fails.
5. Drop rows that make no sense, and count them. Look at every campaign that exists or was listed, and take names and covers from the campaigns.
6. Build the new database with a new installation ID and a counter at 0. Read it back and compare every row.
7. **Desktop:** compare the originals once more, then delete the working copies.
8. Create the marker. **Only this makes the new database the current one.**

| Data                            | After recovery                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Installation ID, change counter | Always new, even if the old ones can be read ("The change counter" below). The report has the old ID, if it was readable |
| Campaign that can be looked at  | Listed with its own details                                                                                              |
| Missing, damaged or busy one    | Its old entry stays, marked for the next repair                                                                          |
| Listed, but never saved         | Dropped, and named in the report                                                                                         |
| Notes and archived campaigns    | Every readable row. The rest is counted                                                                                  |

- **The report says what was kept, what couldn't be read, and whether reading a table stopped early,** in which case nobody knows how many rows are missing. SQLite ignores its log from the first damaged entry on without saying so. The report therefore says that recent changes may be missing whenever there was a log or no database file, and always in the browser.
- **Damage that still looks like a valid row can't be detected.** The app checks IDs, states and types, not whether a name or date is the right one.
- If the campaigns can't be listed, recovery fails, because the new list would silently miss some.
- **It can stop anywhere and be repeated.** Before the marker, the damaged database stays the current one and is reported at each start. A repeated recovery reads it again and uses the next number. Unfinished attempts stay on disk, unused.
- If creating the marker succeeds but forcing it to disk fails, recovery reports an error although the new database is complete. The next start uses it.
- **The damaged database is never changed, renamed or deleted.** It still holds campaign names, so permanent deletion has to cover it later.
- A browser may discard a damaged database by itself, and the app can't prevent that. The marker then shows that something is missing.
- On desktop, reloading the page ends a recovery that it had started.

### Keeping the catalog right

The rules are in `Catalog` in `packages/core/src/device/catalog.ts`, the same for both platforms. The platforms only read and write entries, hold the locks and look at campaigns.

- **Creating:** refuse an ID that is already listed, even if its campaign is missing. Create an empty database and keep it open, which fails if there is one already. Then take the update lock, note the campaign ID as "creating", save the whole campaign in one commit, and fill in the entry. If the app stops before the ID is noted, or the lock isn't free in time, an empty database stays on disk that nothing lists. It never held anything.
- **Changing a name or cover:** mark the entry "needs checking", save the campaign, then copy what was saved and clear the mark.
- **After a crash,** unfinished and marked entries are read again from their campaign. An entry whose campaign was never saved is dropped.
- **Opening:** look for the campaign and open it without creating anything, then take its update lock, check and if certain repair its content ([ADR 0003](0003-local-storage.md)), and correct its entry. An unknown campaign leaves nothing behind, and a listed one that is gone keeps its entry.
- **The campaign's update lock is held from the mark until the copy.** A lock for the copy alone would let another tab clear a mark just before a crash. An entry can only be written by whoever holds the lock.
- **The mark survives a crash, and the lock doesn't.** Repair therefore handles every entry that is marked but not locked. It can be stopped and repeated at any point.
- If the mark can't be saved, the campaign isn't changed.
- A failed catalog update never makes a saved change look failed.

The campaign's own record has its name and cover in one section, `profile`. A description has a section of its own. Both are visible only to the DM unless shared, and sharing `profile` shares the name and cover together.

| Section of the campaign's record | Content                                                                    |
| -------------------------------- | -------------------------------------------------------------------------- |
| `profile`                        | `name`: required, 100 characters at most. `cover`: a built-in picture's ID |
| `description`                    | `text`                                                                     |
| `ruleset`                        | `label`: free text, or nothing. The app doesn't use it yet                 |

`createCampaign` writes all three, DM only, in the same change as the campaign and its DM.

### Looking at a campaign

Looking never creates, migrates or changes a campaign. The result is worked out each time and never saved:

| Result                           | Meaning                                                                                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `found`                          | Its name, cover and revisions                                                                                                                               |
| `missing`                        | There is no database                                                                                                                                        |
| `empty`                          | There is a database, but no campaign was ever saved in it: no records and no history                                                                        |
| `copy`                           | It holds another campaign                                                                                                                                   |
| `damaged`                        | It can't be read, or on desktop its own record is gone                                                                                                      |
| `inconsistent`                   | Browser only: its own record is missing or doesn't match its history. It stays listed and marked, because only opening finds out whether it can be repaired |
| `newer-version`, `older-version` | Another layout. An older one would have to be migrated first                                                                                                |
| `in-use`                         | Desktop only: it is open in this or another copy of the app, or another copy is looking at it                                                               |

- **On desktop** the database is opened read-only, and closing never moves the log. SQLite's `immutable` mode isn't used, because it ignores changes that are still in the log after a crash. SQLite may leave an empty log and a shared-memory file beside the database, as in "Damaged databases". While looking, the app holds `campaign.lock` shared.
- **In the browser** the database is opened without a version, and the step that would create it is canceled.
- If looking itself fails, nothing is known, so the entry stays as it is.

### Missing, copied and damaged campaigns

- A missing database keeps its entry, and the list shows it as missing. Only an entry that never had details is dropped, because its campaign was never saved. If the campaigns can't be listed, none is called missing. **Nothing creates an empty replacement:** opening a campaign can't create one.
- A folder whose name doesn't match the campaign inside is reported as a copy and not opened.
- A damaged, busy or newer campaign keeps its entry and shows why.

### Rebuilding

The app lists the campaign folders or databases that exist, marks all of them for checking in one step, and then repairs them one by one, reading only each campaign's own record. If it is stopped, the marks stay and the next repair continues. A desktop campaign that is open stays marked until it is closed or changed. Clearing a browser's site data removes the campaigns too, so nothing is left to rebuild from.

### The change counter

Each number is taken and saved in one write transaction, so tabs and windows never get the same one. A crash can skip a number, which is harmless.

**A recovered or restored device database never continues an old counter.** It gets a new random installation ID, and its counter starts at 1. Nothing can prove that a saved counter is the latest, and jumping ahead by some amount only makes a repeat less likely. The ID gives no access, so replacing it loses nothing.

**The counter is information only.** Changes are identified by their change ID, a random UUID that needs neither the ID nor the counter. Cloning a computer repeats both, but new change IDs are still random. Within a campaign, the store refuses a local change whose ID is already used. Before synchronization is built, `receive` must also compare the content of a change whose ID it already has, instead of assuming that it is the same. Command IDs are random, one for each action, and the store checks them in the step that saves.

## The IndexedDB backup gate

> **No second layout or schema version of an IndexedDB database may be released until backup-before-migration is implemented and tested.**

There are two kinds of IndexedDB database, each with its own layout number:

|               | Campaign database                | Device database                       |
| ------------- | -------------------------------- | ------------------------------------- |
| How many      | One for each campaign            | One for each browser profile          |
| Contains      | The only live copy of a campaign | An index, and this device's own notes |
| Layout today  | 1, unchanged by this ADR         | 1, not used by the app yet            |
| Second layout | **Blocked by the gate**          | **Blocked by the gate**               |

**The device database waited for the gate as well.** Its installation ID and notes can't all be made again, so its first layout wasn't added until the backup from Phase 1B.3a was implemented, tested and merged ([ADR 0003](0003-local-storage.md)).

- **Before either platform gets a second device layout,** all of this is needed: a merged and tested backup and migration for the device database on desktop, the real migration tested on databases saved by the released layout 1, failure and kill tests at every step, and separate approval. ADR 0003 lists what exists today.
- The empty marker databases hold no data and never change layout.
- The campaign database keeps layout 1 and its three stores, and campaign content keeps schema version 1.
- **A second gate applies to both kinds:** no second layout until interrupted upgrades are safe and recoverable in Firefox ([ADR 0003](0003-local-storage.md)).
- The gate exists because a failed migration could destroy the only copy of a campaign. The device database must never hold the only copy of campaign content. **Campaign data may not be put there to avoid changing the campaign layout.**

## Archiving, removing and erasing

| Action                  | What it does                                                 | What it keeps                      | When                                               |
| ----------------------- | ------------------------------------------------------------ | ---------------------------------- | -------------------------------------------------- |
| **Archive**             | Moves the campaign to an "Archived" list on this device only | Everything. It can be undone       | Phase 1B                                           |
| **Remove from library** | Hides it on this device. It can be added back                | All campaign data and backups      | Plan PR 11                                         |
| **Permanently erase**   | Deletes the campaign's data                                  | Exports and other copies elsewhere | Plan PR 11, after a backup-retention policy exists |

- **Archiving is a personal choice, not campaign data.** It is kept on the device, never in the campaign, its history, a backup or an export. An imported campaign therefore starts unarchived.
- **It should belong to a member:** one entry for each campaign and member, so two people sharing a campaign can archive it independently.
- **Until the app can tell reliably which member is using it, there is one entry for each campaign on each installation.** The device's note of a member isn't proof of who is there. A later version adds the member to the entry. Archiving gives and removes no access, so it needs no authorization.
- Removing must say: "This only hides the campaign on this device. Its data stays here and still uses space." **Nothing may suggest that it deletes anything.**
- For a missing campaign, "Remove from list" clears only the entry.
- On desktop, backups made before a migration are inside the campaign's folder, so erasing the folder would delete them too. That needs the policy in [ADR 0011](0011-change-history.md) first.

## Consequences

- No account, sign-in or cloud service is needed.
- Moving a campaign is simple, and so is misusing a full export. The app can only warn.
- The catalog holds copies of campaign names, so permanent deletion must clear those too.
