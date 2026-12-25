# 0011: Change history, conflicts and permanent deletion

Status: accepted, 2026-12-24. **Documented only.** Implementation starts in Phase 1, and the types below are contract sketches. This replaces the `rev` counter in [ADR 0003](0003-local-storage.md).

## Context

A revision counter prevents a stale save on one device. It can't detect that two offline devices both went from revision 4 to 5 with different content. Adding that later would mean changing every stored record.

## Decision

**A revision is the ID of the change that wrote it.** Change IDs are random UUIDs, so devices never need to coordinate.

```ts
type ChangeSet = {
  changeId: string; // created by trusted code
  commandId: string; // from the caller, makes retries safe
  actorId: string; // from the session, never from the request
  replicaId: string; // this installation
  seq: number; // this installation's own order
  at: string; // for display, never for ordering
  checks: Check[]; // the revisions, audiences and status the decision relied on
  ops: Operation[];
};

type Operation = {
  target: HeaderRef | PartRef;
  parents: string[]; // the change IDs this one replaces
  action: 'put' | 'tombstone' | 'erase';
  value?: unknown;
  covers?: PartRevision[]; // record deletion only: every part revision it deletes
};
```

- A header and each of its parts are separate targets, so edits to different parts don't conflict.
- A target has one or more **current versions**. More than one means a conflict.
- **A local commit must name exactly the current versions as its parents**, and every entry in `checks` must still be true. Otherwise nothing is saved and the caller gets a conflict.
- New content has no parents, a normal edit has one, and a resolution names every version it settles.
- `replicaId` is stored outside the campaign folder, so a copied folder doesn't impersonate the original device. Restoring or importing creates a new campaign with a fresh history.

## Conflicts

A change from another device is compared for each target:

| The incoming change                                              | Action                                                      |
| ---------------------------------------------------------------- | ----------------------------------------------------------- |
| Is already stored                                                | Ignore it                                                   |
| Names all current versions as parents                            | Apply it                                                    |
| Descends from an older version, or only some of the current ones | **Keep it beside every current version it doesn't replace** |
| Names a parent this device doesn't have                          | Hold it until the missing history arrives                   |

**Keeping both versions**

- Each current version is stored whole: content, audience, change ID, parents, author and time. Neither replaces the other, and neither is chosen automatically.
- The screen keeps showing the version this device already had, marked as conflicted. The DM can open both.
- Players see a conflicted target only if **every** current version allows them to. A deletion allows nobody. Conflict details are for the DM only.
- A normal one-parent edit is refused until the conflict is resolved, because it would silently pick a side.

**Resolving**

- The person keeps one version, keeps the other, or writes a combined one.
- Any choice creates a **new change whose parents are both conflicting changes**. If three devices diverged, it names all three.
- The resolved change becomes the only current version, and the next edit names it as its parent.
- Both earlier versions stay in history and can be recovered until they are permanently deleted.
- If two devices resolve the same conflict separately, their resolutions conflict and are handled the same way.

**Deletion against an edit.** A record tombstone lists every part revision it covers. A part change outside that list, such as an edit made offline, conflicts with the deletion. The resolution restores or deletes the record, and its parents name both the tombstone and the edit. On one device, a deletion with an out-of-date list is refused, so it can't discard an edit nobody has seen.

A change set arrives whole or not at all. Each target in it is compared separately, so one can conflict while another updates.

## Safe retries

Committed commands are recorded by campaign, **actor** and command ID, with a digest of the command's content and its change ID. No response content is stored.

Every submission, including a retry, follows this order:

1. Take the identity from the session.
2. Validate the command.
3. **Authorize it against current permissions.** If that fails, return the usual denial, with no sign that the command was ever committed.
4. Look up the command ID for this actor.
   - Same content: return "already saved" and change nothing.
   - Different content, or an erased command ID: reject. Both give the same generic answer, which says nothing about the earlier command.
   - Not found: check parents and commit.

- "Already saved" carries no campaign content. The caller reads the current state through the viewer-specific reader, so an old result can't reveal something the actor has since lost.
- When content is permanently deleted, each command that wrote it is reduced to an **erased command record: actor, command ID and the status "erased"**. The digest is removed. So is the link between command and change: the command record loses its change ID, and the change set loses its command ID. **The change ID itself stays in the change history**, as described under "History after permanent deletion". If a command also wrote other records, the whole command record is still reduced, because its digest covered the erased content.
- An erased command ID can never be used again by that actor, even to retry the original command.
- Another actor's use of the same command ID has no effect and can't be detected.
- Parents are checked after the lookup, so a valid retry isn't mistaken for a conflict.
- Rejected commands aren't recorded. Sending one again evaluates it again.

## Deleting

**Delete** adds a tombstone and keeps the content, so the record can be restored.

**Delete permanently** erases the content of a record or section from the live campaign. It needs a separate confirmation and can't be undone.

| Place                              | What happens                                                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record and sections                | Content, names, type and audiences are erased                                                                                                               |
| Change history                     | Every value of the erased targets is removed, along with the audiences and status saved with its checks, including in change sets shared with other records |
| Conflicting versions               | Removed                                                                                                                                                     |
| Command records                    | Reduced to actor, command ID and "erased", with no content or digest                                                                                        |
| Link index                         | Its links are removed. Links to it from other records stop working                                                                                          |
| Search indexes                     | Its entries are removed                                                                                                                                     |
| Caches                             | Removed from memory, open previews and other open tabs or windows. A suspended tab does this when it next runs                                              |
| Assets                             | Deleted if nothing else in the live campaign uses them, counting deleted records that can still be restored                                                 |
| Thumbnails and other derived files | Deleted with their asset                                                                                                                                    |

### History after permanent deletion

**Permanent deletion never removes a change ID or a parent link from the change history.** Each erased change becomes a content-free history tombstone:

| Kept in the change history                               | Removed                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------ |
| Change ID and parent change IDs                          | Every value                                                  |
| Target record and section IDs, and the kind of operation | Audiences, status and type                                   |
| For a record deletion, the revisions it covered          | Command ID, content digest and any other link to the command |
| Author, installation, its order and time                 |                                                              |

The deletion is itself a change with the action `erase`. Its parents are all current versions, and it becomes the only current version. Every existing parent reference still points to a change that exists, so the comparison rules under "Conflicts" work without exceptions:

| A change arrives from an offline device           | Result                                                                           |
| ------------------------------------------------- | -------------------------------------------------------------------------------- |
| It is one of the erased changes                   | Its ID is known, so it is ignored and its content isn't stored again             |
| It is an edit made from an erased version         | Its parent is known and older than the erasure, so it conflicts with the erasure |
| It is a resolution or edit made after the erasure | It names the erasure as a parent, and is handled normally                        |

In the second case, the offline edit is new content that this device never erased. It is kept for the DM only, who either restores it or erases it too. The resolution names both the erasure and the edit as its parents. The erased versions themselves can't be recovered or compared, so the DM sees "permanently deleted" in their place.

### Status

| Status         | Meaning                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------- |
| **Failed**     | The database transaction didn't commit. Nothing was erased                                        |
| **Pending**    | The content is erased from the campaign and can't be opened, but cleanup of old copies is running |
| **Incomplete** | Cleanup couldn't finish. The app says why, keeps the task and tries again                         |
| **Deleted**    | Every required step below is finished and checked                                                 |

**The app never says "deleted" while a deletion is pending or incomplete.** The task is saved in the same transaction as the erasure, so it continues after a crash or restart. A pending or incomplete deletion can't be undone, and stays visible to the DM.

### Desktop procedure

SQLite can leave deleted content in unused pages and in its write-ahead log (WAL). `secure_delete` is therefore on for every connection from the moment a campaign is created, not only during a deletion, because ordinary edits leave old content behind too.

1. **Prepare.** Stop new reads of the target and finish the app's open read transactions. Rust owns every connection, and only one copy of the app runs.
2. **Erase.** In one transaction, erase everything in the table above and save the cleanup task. SQLite overwrites the freed database content with zeros.
3. **Clear the WAL.** Older copies can remain in the WAL until it is checkpointed. Run `wal_checkpoint(TRUNCATE)` with a time limit. It counts as done only if SQLite reports that it wasn't blocked and the WAL file is empty.
4. **Delete files.** Remove unused assets, their thumbnails, and any unfinished migration or import copies in the campaign folder.
5. **Finish.** Remove the cleanup task, which holds asset IDs, and clear the WAL again. Then report "deleted".

| Case                             | What happens                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Active readers**               | A reader can stop the WAL from being cleared. The app closes its own. If another program has the database open, the deletion stays pending, then becomes incomplete and asks the person to close that program |
| **Rollback journals**            | Campaign databases use a WAL, so there should be none. If one exists, SQLite must recover it before the deletion starts. If it can't, nothing is erased and the deletion fails                                |
| **Shared-memory file**           | Holds an index of the WAL, not campaign content                                                                                                                                                               |
| **Temporary tables and indexes** | Kept in memory with `temp_store=MEMORY`                                                                                                                                                                       |
| **Statement journals**           | SQLite can write these to disk whatever `temp_store` says. The erasure changes one row at a time to avoid them. SQLite deletes any it creates, but doesn't overwrite them                                     |
| **`VACUUM`**                     | Not used for erasure, because it writes a temporary copy of the database                                                                                                                                      |
| **Full-text search tables**      | `secure_delete` doesn't fully clean them. Phase 1 search is in memory. Adding such tables later needs its own erasure step and tests                                                                          |
| **A file can't be deleted**      | The deletion is incomplete and is tried again                                                                                                                                                                 |

### Browser procedure

Records and assets are erased in one IndexedDB transaction, and the app reports "deleted" only after it completes. If it fails, nothing was erased. Other open tabs are told to drop the content and must check again before showing it. The app can't control the browser's own files, so old bytes may stay on disk until the browser removes them.

### Not forensic erasure

"Deleted" means the content is gone from the live campaign's database, history and asset files, and that the app can't recover it from them. Backups are separate, as described below. **It doesn't mean that specialist tools can't.** Emptying or deleting a file doesn't overwrite its old disk blocks. Operating system snapshots, disk backups and storage hardware can also keep old data.

### What stays and what isn't reached

**What stays:** the tombstone, record and section IDs, change IDs, parent links, author, time and erased command records. These contain no campaign content. They stop an offline device from quietly bringing the record back, and stop an old command ID from being used again.

**What permanent deletion doesn't reach**

- **Existing backups and exported campaign files aren't changed, and may still contain the content.** Restoring or importing one brings it back.
- Text elsewhere that mentions the content, such as a name typed in another record.
- Copies other people already have.

The confirmation says so:

> **Delete "Vex" permanently?** This erases it from this campaign and its history. You can't undo this. Backups and exported files you already made aren't changed and may still contain it.

Each backup is self-contained, with its own copy of every asset, so deleting a live asset neither damages a backup nor leaves a shared copy behind.

## Consequences

- Synchronization can be added with new tables for each device's progress and held changes. Existing records don't need a new layout. The sync protocol itself isn't designed here.
- History grows with use. Its values may be trimmed later, but change IDs and parent links must be kept.
- Self-contained backups use more disk space.

## Required tests

The storage suite runs these against every database.

**Two devices**

1. Two devices start with the same section, last written by change P.
2. Device A edits it with change A, and device B with change B. Both name P as their parent.
3. Device A already has change A and then receives change B. Both versions are complete and readable, and neither was overwritten.
4. A one-parent edit is refused while the conflict is open.
5. Change R resolves it, with A and B as its parents. It is then the only current version, and A and B are still recoverable from history.
6. The next edit names R as its parent. An edit naming A or B is refused.
7. Device B receives A and R in either order and ends with the same current version.
8. Receiving any change twice changes nothing.

**Retries:** the same command twice; an erased command ID with the original content and with new content, which must give the same answer as any other reused ID; the same ID with different content; the same ID from two actors; a retry after losing access, which must look like any other denial.

**History after permanent deletion:** erase a section that has a resolved conflict in its history. Every parent reference must still find its change. Receiving an erased change again stores nothing. An offline edit of an erased version conflicts with the erasure, and is resolved by a change naming both as parents. The next edit names that resolution.

**Permanent deletion:** plant unique text in a name, a section, history, a conflicting version, an asset and its thumbnail. Erase it, then search the live campaign through every interface, and on desktop search the raw database, log and asset files. Check that no digest or link between a command and its change remains. Stop the app after each step and check that it finishes.

On desktop, hold a read transaction open, make a file impossible to delete, and block the checkpoint. In each case the status must be pending or incomplete, never "deleted", and must reach "deleted" once the cause is removed. Check that an earlier backup still contains the text.
