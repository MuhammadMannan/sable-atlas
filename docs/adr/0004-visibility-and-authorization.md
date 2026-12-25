# 0004: Part-level visibility and runtime authorization

Status: accepted, 2026-12-24. Not implemented.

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

## Required test

Run the same session with and without extra secret changes. Every player's normalized output must be identical.

Also run every command as every role that may not use it, with forged identities, guessed IDs and an audience that changes mid-command. All must be refused without revealing why.

## Limits

- Anyone with access to the DM's files can read the whole campaign.
- Revealed information can't be taken back.
