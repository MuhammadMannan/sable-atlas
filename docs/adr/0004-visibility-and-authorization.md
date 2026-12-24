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

## Required test

Run the same session with and without extra secret changes. Every player's normalized output must be identical.

## Limits

- Anyone with access to the DM's files can read the whole campaign.
- Revealed information can't be taken back.
