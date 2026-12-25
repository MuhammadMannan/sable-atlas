# 0014: Campaign identity and the campaign catalog

Status: accepted, 2026-12-25. **Documented only.** Implementation starts in Phase 1B ([plan](../phase-1-plan.md)). Changed in Phase 1B.3a: archiving is kept on the device instead of in the campaign, and the backup gate also blocks the device database's first layout.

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
| Installation ID and change counter                                                      | Replaced together, so no pair is used twice    |

On desktop it is a small SQLite file owned by Rust. In the browser it is its own IndexedDB database.

### Keeping the catalog right

- **Creating:** note the campaign ID as "creating", save the whole campaign in one commit, then fill in the entry.
- **Changing a name or cover:** mark the entry "needs checking", save the campaign, then copy what was saved and clear the mark.
- **After a crash,** unfinished and marked entries are read again from their campaign. An entry whose campaign was never saved is dropped.
- Opening a campaign compares revisions and repairs its entry.
- Copying runs one at a time for each campaign, so an older name can't replace a newer one.
- A failed catalog update never makes a saved change look failed.

### Missing, copied and damaged campaigns

- A missing database keeps its entry, marked as missing. **Nothing creates an empty replacement:** the app checks that a campaign exists before opening it, because opening one creates it.
- A folder whose name doesn't match the campaign inside is reported as a copy and not opened.
- A damaged, busy or newer campaign keeps its entry and shows why.

### Rebuilding

The app lists the campaign folders or databases that exist, reads only each campaign's own record, and writes a new index. It uses a read-only inspection that never creates or migrates anything. Clearing a browser's site data removes the campaigns too, so nothing is left to rebuild from.

### The change counter

The counter is increased in one step in the device database, so tabs and windows never get the same number. Gaps are harmless. **It is information only.** Restoring or cloning a computer can repeat numbers, so synchronization must identify changes by change ID. Command IDs are random, one for each action, and the store checks them in the step that saves.

## The IndexedDB backup gate

> **No second layout or schema version of an IndexedDB database may be released until backup-before-migration is implemented and tested.**

There are two kinds of IndexedDB database, each with its own layout number:

|               | Campaign database                | Device database                            |
| ------------- | -------------------------------- | ------------------------------------------ |
| How many      | One for each campaign            | One for each browser profile               |
| Contains      | The only live copy of a campaign | An index, and this device's own notes      |
| Layout today  | 1, unchanged by this ADR         | Doesn't exist. **Blocked by the gate too** |
| Second layout | **Blocked by the gate**          | **Blocked by the gate**                    |

**The device database waits for the gate as well:**

- **It may not be added, not even at its first layout, until backup-before-migration is implemented, tested and merged.** Creating an empty database migrates nothing, but its installation ID, counter and notes can't all be made again, so its first layout must not ship without a safe way to a second. Phase 1B.3a builds the backup ([ADR 0003](0003-local-storage.md)). Adding the device database is a separate step that needs its own approval.
- The campaign database keeps layout 1 and its three stores, and campaign content keeps schema version 1.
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
