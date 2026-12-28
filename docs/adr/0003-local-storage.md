# 0003: Local storage and portable archives

Status: accepted, 2026-12-24. The record types, storage contract and in-memory store are in `packages/core/src/storage`, which has the exact types; the ones below are simplified. The IndexedDB store is in `apps/client/src/platform/indexeddb`. The SQLite store is in `apps/client/src/platform/sqlite`, with its Rust side in `apps/desktop/src-tauri/src/storage`. **Asset storage, archives and the campaign catalog are documented only.** [ADR 0011](0011-change-history.md) replaces the `rev` counter with change IDs and defines conflicts, retries and deletion.

## Context

Desktop and browser databases have different transaction rules. IndexedDB ends a transaction when code waits on unrelated work. Domain logic must not depend on either.

## Records

```ts
type RecordHeader = {
  id: string;
  campaignId: string;
  type: string;
  schemaVersion: number;
  status: 'draft' | 'published';
  createdBy: string; // drafts are visible to their author
  revision: string; // change ID of the main version, ADR 0011
  deletedAt?: string; // parts have these two as well
  restorable?: string[]; // the versions a deletion ended, ADR 0011
};

type RecordPart = {
  recordId: string;
  key: string; // opaque to players: a key can be a spoiler
  audience: Audience; // ADR 0004
  data: unknown; // validated by record type
  revision: string; // change ID of the main version, ADR 0011
};

type StoredRecord = {
  header: RecordHeader;
  parts: RecordPart[];
  conflicts: ConflictEntry[]; // empty unless offline devices diverged
};

// One other current version of a header or part. Its content is in the change history.
type ConflictEntry = { target: HeaderRef | PartRef; changeId: string };
```

## Storage contract

```ts
interface StoragePort {
  get(ids: string[]): Promise<StoredRecord[]>;
  query(query: IndexedQuery): Promise<StoredRecord[]>;
  history(recordId: string): Promise<StoredChange[]>; // every version, for conflicts
  commit(change: ChangeSet): Promise<CommitResult>; // local commands
  receive(change: ChangeSet): Promise<ReceiveResult>; // changes from another device
  subscribe(scope: Scope, listener: (change: ChangeSet) => void): () => void;
}

interface AssetPort {
  put(bytes: Blob): Promise<AssetId>;
  open(id: AssetId): Promise<Blob>;
  has(id: AssetId): Promise<boolean>;
  delete(id: AssetId): Promise<void>;
}
```

- Desktop uses SQLite, owned by Rust, with assets as files. The browser uses IndexedDB for both.
- **`commit` is the only write for local commands, and it applies everything or nothing.** It checks every parent and every entry in `checks`, and records the change set in the same transaction. If one target is stale, no target changes and the caller gets a conflict. **Nothing is overwritten silently.**
- `receive` is only for a change set that another device has already committed. It also saves everything or nothing, but a divergent target becomes a stored conflict instead of a refusal. [ADR 0011](0011-change-history.md) defines it. **In Phase 1 only the storage tests call it.** No command, screen or network code can reach it.
- Interactive transactions aren't exposed. Commands read, compute, then commit.
- `query` supports a fixed set of indexes that both databases implement.
- Expected failures are values: conflict, quota exceeded, corrupt, not found.
- Data migrations are shared TypeScript functions. Table layouts migrate separately on each platform. A backup comes before any migration.
- Asset IDs come from content hashes. Players never receive a hash as permission to read a file.

`StoragePort` returns everything, so only trusted code may hold it. Player-facing code gets the viewer-specific reader from ADR 0004.

## Phase 1 details

| Topic            | Desktop                                            | Browser                                             |
| ---------------- | -------------------------------------------------- | --------------------------------------------------- |
| Layout           | One folder per campaign: database, assets, backups | One database per campaign, and a small catalog      |
| Access           | Narrow Rust commands. The webview can't send SQL   | Directly, from the storage adapter only             |
| Durability       | Write-ahead log with `synchronous=FULL`            | `durability: 'strict'`                              |
| Multiple windows | Several copies may run, one for each open campaign | Tabs notify each other; a stale write is a conflict |

- **One database per campaign** contains damage, backups, migrations and deletion, and stops one campaign's query from returning another's data. Searching across campaigns would need extra work.
- Assets are saved before the record that refers to them, so a crash leaves an unused file, not a broken link.
- **Migration:** back up, migrate a copy, validate it, then switch. A failure leaves the original untouched. A database from a newer app version is refused, not changed.
- **Erasure:** `secure_delete` is on for every SQLite connection from creation, and temporary tables stay in memory. [ADR 0011](0011-change-history.md) defines permanent deletion.
- **Recovery:** a damaged database is kept and reported. Restoring a backup creates a new campaign.
- Browser backups are deleted along with the site's data, so an exported file is the real protection there.

## Details settled in PR 3

- **Every store uses the same rules.** `decideCommit` and `decideReceive` in `packages/core` decide on a change and list everything it writes. A store loads what `stateNeededFor` names, asks for the decision and saves the writes, all in one write transaction. SQLite needs a transaction that stays open while the rules run, or a check that nothing changed since loading.
- **Saved means finished.** The browser store reports success only after the transaction completes. If a write fails, it waits for the transaction to end before saying so.
- **Full storage** is the result `storage-full`, and nothing is saved.
- **Browser layout.** Each campaign database has records, changes and commands. Change rows also list the records they wrote to or checked, by ID only.
- **Browser migrations** run in the one transaction IndexedDB gives an upgrade, instead of on a copy. Every record is then compared with its history. If a step or that check fails, the database stays exactly as it was. **That isn't true if the page closes during a migration in Firefox**, as described in "Half saves in Firefox". A migration may wait only for that transaction's own requests.
- **Other tabs** are told about saved changes, including erasures. A tab closes its database when another tab needs to migrate it, and its later writes fail without saving.

**Release gate: a second IndexedDB layout must not be released until backup-before-migration is implemented and tested in the browser.** Phase 1B.3a added that step and its tests, described below. They are merged, so the device database in [ADR 0014](0014-campaign-identity-and-catalog.md) could be added at its first layout. A second layout of either database still needs its own tests, with the real migration. Only layout 1 of each is released, so nothing is migrated or backed up today. The [release checklist](../release-checklist.md) repeats this gate.

**Second release gate: no second production IndexedDB layout, of either database, until interrupted upgrades are safe and recoverable in Firefox.** The first gate being met isn't enough. "Half saves in Firefox" explains why.

## Details settled in PR 4

- **Deciding without an open transaction.** The rules run in the webview and Rust owns the database, so no transaction stays open between them. Rust gives the position of the newest change along with the data. It saves only if that position is still the newest, checked inside the write transaction. Otherwise the store loads and decides again.
- **Narrow commands.** The webview can create, open, read, save and finish a deletion, but can't send SQL or a path. A campaign's folder name must be a lowercase UUID.
- **Rust doesn't interpret content.** It stores records and changes as JSON, with their IDs and record type in columns for lookups.
- **SQLite is built into the app,** so every system runs the same version.
- **Desktop migrations** follow the rule above. Rust backs up to `backups/before-layout-<version>.db` and checks that file, migrates a copy, and lets the webview compare every record with its history. Only then does the copy replace the original, in one step. **If the backup fails, the migration doesn't start.** These backups aren't deleted automatically yet.
- **Durability on macOS** also needs `fullfsync`, because macOS otherwise confirms a save before it is on the disk.
- **A second copy of the app** can't open the same campaign. A lock file prevents it, and the system frees the lock after a crash.
- **Damaged and newer databases** are reported and not changed. Reading a newer one can leave an empty log file beside it.

**Not verified:** sudden power loss, and how long a large campaign takes to open. The tests kill the app, but the system keeps running, and opening a campaign checks its whole database.

## Creating and opening are separate

Settled in Phase 1B.4a.

- **Opening never creates anything.** A campaign that doesn't exist, or an ID that isn't a lowercase UUID, gives `missing` and leaves no database, folder or lock file.
- **Creating never touches an existing database.** It then reports `exists`, even if that database is empty.
- A database without records and history is `empty`. Opening reports that and leaves it as it is.
- The browser looks at the names of the databases first. If the database is gone by the time it is opened, the step that would create it is canceled.
- On desktop, Rust looks for the database file, takes `campaign.lock` without creating the folder, looks again, and opens SQLite without permission to create a file. **Known exception:** if someone copied a campaign folder by hand without its `campaign.lock`, and its database disappears at exactly that moment, an empty `campaign.lock` can stay in the folder.
- On desktop, another copy of the app may hold `campaign.lock` for a moment while it looks at the campaign. Opening therefore tries again for up to a second before it reports `in-use`.

The order in which the locks are taken is in [ADR 0014](0014-campaign-identity-and-catalog.md).

## Browser backups before a migration

Settled in Phase 1B.3a. The code is in `apps/client/src/platform/indexeddb/backup.ts` and `database.ts`.

**No IndexedDB transaction can cover two databases, so the backup and the migration aren't one atomic step.** The order makes them safe instead:

1. Take a browser lock, so two tabs can't back up or migrate the same database at once.
2. Read the whole original in one read-only transaction, and compare every record with its history.
3. In a separate database, write every row and a completion marker in one transaction.
4. Read the backup again and compare every row with step 2.
5. Start the original's upgrade transaction, during which nothing else can write to it. First compare its layout and every row with step 2. If anything changed, stop the upgrade, delete the backup and begin again, three times at most.
6. Migrate in that same transaction, then check the content again.

| If this happens                                     | The original                                           | The backup                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| The backup can't be written, or storage is full     | Unchanged, not migrated                                | An incomplete one is deleted. A complete one from an earlier attempt stays                      |
| The backup differs from the original                | Unchanged, not migrated                                | Deleted                                                                                         |
| The original is damaged                             | Unchanged, not migrated                                | A new one isn't made, so an earlier good one stays                                              |
| Another tab saves something after step 2            | Keeps that edit                                        | Deleted and made again                                                                          |
| The migration fails                                 | Unchanged                                              | Stays                                                                                           |
| The browser stops while the backup is being written | Unchanged                                              | Has no marker, so it is never restored or used. The next attempt replaces it                    |
| The browser is killed later                         | Unchanged                                              | Complete. The next attempt replaces it, because the original may have changed since it was made |
| **The page closes during the migration in Firefox** | **May be half migrated, under the new version number** | Complete, and still holds the old content. Nothing restores it automatically                    |

- **Without a verified backup there is no migration.** Opening then reports `backup-failed`. Other tabs keep working, because they are asked to let go only after the backup is verified.
- **One backup for each layout,** named `backup-before-layout-<version>-of-<database>`, as on desktop. It isn't deleted automatically after a successful migration, and it **may still contain permanently deleted content** ([ADR 0011](0011-change-history.md)).
- **Restoring** creates a new database at the old layout and checks it, all in one transaction. It never replaces an existing database, and needs a complete backup. It copies the content exactly, including the campaign ID. Giving the restored campaign a new ID, and a screen for restoring, belong to plan PR 11.
- **It works for any database** whose rows are plain JSON. Other content, such as files, is refused rather than compared loosely. Storing assets in IndexedDB will need an extension first.

**Limits**

- The browser may delete the backup together with the original, for example when site data is cleared or space runs out. It protects against a failed migration, not against losing the browser's storage.
- The whole database is held in memory while it is backed up and compared, and needs room for a second copy. About 50 MB took 4 to 6 seconds in the three browsers on one Mac. Larger campaigns weren't measured.
- "Verified" means that the browser returned the same rows. It can't prove that they reached the disk. The tests kill the browser, but sudden power loss isn't tested.
- The browser lock needs HTTPS or localhost. Without it, nothing is migrated.

## Half saves in Firefox

Found on 2026-12-28 in Firefox 162, after a storage test failed in CI. **If a page closes while code that runs after an `await` is queuing writes, Firefox stops the code but still saves the writes queued until then.** The transaction is then half saved, against the IndexedDB rules. Calling `commit()` doesn't help. Chromium and WebKit didn't do this in any test. The behavior is tested; the reason inside Firefox is a guess.

**Saving: fixed.**

- **Writes that belong together are queued at once, inside a request's own event,** where Firefox cancels the transaction instead. `queueWrites` in `requests.ts` does this for the campaign, catalog, device and backup databases. Every IndexedDB transaction with more than one write must use it, and nothing in it may wait. The one exception is the device's completion marker, whose two writes only make the browser save the marker, and mean nothing themselves.
- **This doesn't make two databases atomic.** Marks and completion markers still do that work.

**Noticing.** The browser store compares records and history in both directions:

- **Each record must be what its history says,** and each change in the history must have its records. A missing record is noticed because the changes that wrote it are still there.
- **Each change must be listed under exactly the records it wrote.** Everything else finds a record's history through that list. Only opening and migrations check this, because it means reading the whole history.
- **When a campaign opens:** all of them. A half save is always the last change at first, but later edits to other records can follow it, so looking at only the last change isn't enough. 1,000 records with 20,000 changes took 0.6 to 0.9 seconds in the three browsers on one Mac.
- **Before each save, and before calling a retry "already saved":** only the records that the change writes to or relies on, in both directions. If one is wrong, the answer is `inconsistent` and nothing changes. Through the gateway, only someone who may make that change gets this answer ([ADR 0004](0004-visibility-and-authorization.md)).
- **A deleted record isn't a missing one.** Deleted and erased records stay as marked rows, so a record that has a history but no row is always damage. **Any feature that removes rows must change this check first.**
- Erased content without the erasure that erased it counts as wrong. This is how a permanent deletion that stopped early is noticed.

**Repairing.** A half save is finished when the campaign opens only if all of this is true:

1. It is the newest change, and only records it writes to are wrong.
2. It is complete in the history and contains no deletion.
3. Those records are exactly as they were before it, or as it would have left them.
4. Taking the change back and deciding on it again, with the usual rules, is accepted and gives exactly what is stored already.
5. After it, all of the campaign passes the whole check again, before any of it is kept.

**A new campaign has nothing older to compare with, so it needs more.** It is finished only if its history has one change, and that change is a whole creation as `createCampaign` writes it:

- the campaign with its name, cover, description and ruleset sections, and one member with the role `dm`, and nothing else
- made by that member, with valid values, and visible only to the DM
- no other record or command is stored

Nothing is guessed: a missing DM, role or name is never filled in.

Opening then reports `repaired`. **In every other case, opening reports `inconsistent` and changes nothing.** That includes every half-saved deletion, because a person must decide whether to repeat it. There is no screen for this yet, and no way to open such a campaign.

**Migrations: not fixed.** In a plain test, Firefox kept a half-finished upgrade under the new version number, so the app would take it for finished. The verified backup is made before that and stays. `queueWrites` can't protect a migration that has to read between its writes. Before a second layout, interrupted upgrades need a way to be noticed and recovered from, with tests that close the page at every step in Firefox. **Restoring a backup** has a smaller form of the problem: if the page closes meanwhile, an empty database can stay under the new name, but never part of the content.

### What each platform checks

|                                           | Browser                    | Desktop                                  | In-memory store, only for tests |
| ----------------------------------------- | -------------------------- | ---------------------------------------- | ------------------------------- |
| A change is saved whole or not at all     | Yes, with `queueWrites`    | Yes, SQLite guarantees it                | Yes                             |
| The database is intact                    | The browser's own errors   | SQLite's `quick_check`, on every opening | –                               |
| Records match their history when opening  | Yes                        | **No.** Only after a migration           | No                              |
| Records match their history before a save | Yes, those the change uses | **No**                                   | No                              |
| Can answer `repaired` or `inconsistent`   | Yes                        | **Never**                                | Only when a test makes it       |

**Desktop doesn't notice an intact database whose records differ from their history,** for example after another program changed it. SQLite can't leave one after a crash, which is why the check exists only in the browser.

## What backups cover today

|                             | Implemented and tested                                         | Used by the app             |
| --------------------------- | -------------------------------------------------------------- | --------------------------- |
| Browser campaign database   | Backup, migration and restoring                                | No. No screen opens a store |
| Desktop campaign database   | Backup and migration                                           | No                          |
| Browser device database     | The same backup, connected in `device.ts`                      | No                          |
| **Desktop device database** | **Nothing. An older or newer layout is refused and unchanged** | No                          |

**Second layouts exist only in tests.** Those tests show that a failed step or a killed browser leaves the original unchanged. They don't cover a page that closes during a migration in Firefox, and they don't show that a future migration is right: it must be tested itself, on databases saved by the released layout.

## Archive contract

A `.sable` file is a ZIP snapshot. The app never uses one as a live database.

```text
manifest.json
records/<type>/<id>.json
assets/<sha256>.<ext>
licenses/ATTRIBUTION.md
```

```json
{
  "format": "sable-campaign",
  "formatVersion": 1,
  "minReaderVersion": 1,
  "campaignId": "…",
  "exportedAt": "…",
  "exportProfile": "gm-full",
  "rulesets": [{ "id": "dnd5e-2024", "version": "1.0.0" }],
  "files": [{ "path": "records/npc/….json", "sha256": "…", "bytes": 1234 }]
}
```

- The archive version is independent of the database version.
- Checksums detect damage. They don't prove who made the file.
- Import checks paths and size limits, verifies checksums, validates, migrates in a staging area, shows a preview, then commits.
- Import creates a new campaign by default, with a new campaign ID and a fresh history. Member and record IDs stay, so roles, sharing and links still work. Replacing a campaign is explicit and backs it up first. Merging is deferred.
- **Only a full DM export (`gm-full`) can be imported, and whoever holds one can act as DM.** The export screen must say so.
- **A player export (`player-read-only`) opens for reading and can't be imported.** It is built through the viewer-specific reader and contains no change history, members or roles. [ADR 0014](0014-campaign-identity-and-catalog.md) compares the kinds of copy.

## Consequences

- One contract test suite runs against both databases, including interrupted commits and full storage.
- Browsers can delete stored data, so the app must request persistence and encourage backups.
- Storage works without Supabase. Synchronization is an optional layer on the change log.
