# 0004: Part-level visibility and runtime authorization

Status: accepted, 2026-12-24. The gateway, its commands and the viewer reader are built in `packages/core/src/gateway` and tested over all three stores. **Not built yet:** event feeds, link filtering, search, exports, assets and sign-in. Nothing in the app uses the gateway yet.

## Decision

**Visibility.** A record is a header plus parts. Each part has one audience: public, party, DM only, or named users. Drafts are visible only to their author and the DM.

**Authorization.** All player-facing data is authorized at runtime, in the last trusted process, before it is serialized and sent. Player-facing code reads through a viewer-specific reader that denies by default and builds output from allowlisted fields. Unknown audiences, types and extensions are withheld.

TypeScript branded types help catch mistakes. **They are not a security boundary**, and neither is hiding something in the UI.

**Events.** The raw change log holds before and after values and stays with the authority and the DM. Each viewer gets a separate feed:

| Visible before | Visible after | The viewer receives              |
| -------------- | ------------- | -------------------------------- |
| No             | No            | Nothing, not even a sequence gap |
| No             | Yes           | The current value, no history    |
| Yes            | Yes           | The new value                    |
| Yes            | No            | A removal with the known ID      |

Synchronization, activity feeds and player exports use this feed or reader. Undo is a new command, authorized again. Search runs over data the viewer already has. AI retrieval uses the asking person's permissions.

## Enforcement from Phase 1

Every read and write goes through one trusted gateway, and authorization runs inside it. Lint rules, package boundaries and disabled buttons only help catch mistakes.

- **Identity comes from the session.** A request has no field for role, author or viewer, and unknown fields are rejected.
- **Permissions come from stored data**, not from what a screen says about a record. The commit fails if that data changed after it was checked.
- **Every command declares a policy**, or it can't be registered.
- **Hidden and missing records give the same answer.** Permission is checked before retries and conflicts ([ADR 0011](0011-change-history.md)).
- New content is DM only until someone shares it.
- In Phase 1, players and spectators can only read. "Preview as player" opens a real player session.
- Player-facing data leaves out revisions, dates and authors, because they can reveal earlier hidden edits.
- Links to hidden records are filtered as described in [ADR 0012](0012-text-and-links.md).

**In Phase 1 the gateway and screens share one webview on the DM's computer.** Malicious code running there would have the DM's access, and Rust can't tell who is asking. The gateway accepts only plain, serializable messages, so in Phase 3a a network connection can sit in front of it. It then becomes a boundary between devices.

## Details settled in PR 5

- **Who is asking.** Trusted code opens a session for one user ID, and every request in that session is that user's. A request can't name anyone. **The gateway doesn't prove who the person is.** Phase 1 has no sign-in: the app will open the session for the person using the computer, as the member that this device is in that campaign ([ADR 0014](0014-campaign-identity-and-catalog.md)). Pairing in Phase 3a must establish the ID before it opens one.
- **Where rights are stored.** A member is a record whose ID is the user ID. Its `access` section, always DM only, holds the role: `dm`, `player`, `spectator` or `none`. Every request reads it again. A missing, deleted, draft, conflicted or unknown role gives no access.
- **When rights change midway.** Each command's change set checks the revisions of the member record and its role. If they changed, nothing is saved and the gateway decides again. Reads take the role and the records from the same moment.
- **Retries** are authorized before the store is asked. The role is read once more before answering "already saved", because the store doesn't compare checks for a retry.
- **One answer for every refusal.** `refused` means not allowed, not there, a reused command ID or an erased one. Malformed requests get a reason that never depends on stored data. Unexpected errors go to the app's own log, and the caller only gets `failed`.
- **`inconsistent` is only for someone who may make the change.** It means that a stored record doesn't match its history, so nothing was saved ([ADR 0003](0003-local-storage.md)). Permission is checked first, so everyone else still gets `refused`.
- **Conflicts are for the DM.** Only a DM is told which versions are current.
- **Access can't be changed by accident.** Only `set-access` changes a role. No command deletes a member or the campaign's record, and nobody changes their own role, so a campaign always has a DM.
- **The first DM** is written by `createCampaign`, which trusted code calls directly. It works once for each campaign. It writes the campaign, its name and cover, description and ruleset, and the DM's member record in one change, all visible only to the DM.
- **What players receive:** the record's ID and type, and the key and data of each section they may see, sorted by ID and key. A record with no visible section looks missing. So does one with an unknown type or a newer schema version.
- **Section data is passed on whole.** Until record types define their content, the gateway can't check inside it. **A link or relationship in a visible section would still reveal a hidden record's ID.** The link filter in [ADR 0012](0012-text-and-links.md) must exist before any player reads a real campaign.
- **No event feed yet.** The gateway has no way to subscribe, so nothing can leak through one.

**The gateway is the only way in by agreement, not by force.** Code in the same webview can still open a store or call the desktop storage commands directly. Phase 1 accepts this, as described above. The app must create the gateway in one place and give screens only a session. **That place is planned for Phase 1B.4b and isn't built.** Until links are filtered, it may open sessions only for a DM. It must also stop all saving in a window once a campaign there turned out to be `inconsistent`.

## Required test

Run the same session with and without extra secret changes. Every player's normalized output must be identical.

Also run every command as every role that may not use it, with forged identities, guessed IDs and an audience that changes mid-command. All must be refused without revealing why.

## Limits

- Anyone with access to the DM's files, or to a full export, can read the whole campaign and act as its DM. An installation ID or member ID proves nothing ([ADR 0014](0014-campaign-identity-and-catalog.md)).
- Revealed information can't be taken back.
