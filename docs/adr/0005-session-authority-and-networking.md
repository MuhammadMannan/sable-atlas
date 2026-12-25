# 0005: Session authority and networking

Status: authority model accepted, 2026-12-24. LAN transport **experimental**. **Documented only**: nothing here is implemented, and message names stay provisional until the Phase 3a prototype.

## Decision

Each live session has one authority. Clients send commands. The authority validates, orders and saves them, then sends each viewer their own projection (ADR 0004).

| Step                | Authority runs in           | Transport                                     |
| ------------------- | --------------------------- | --------------------------------------------- |
| Phase 3a: LAN       | The DM's desktop app        | HTTP and WebSocket on the LAN                 |
| Phase 3b: remote    | The DM's desktop app        | Encrypted WebSocket, by a self-hostable relay |
| Later: cloud-hosted | A self-hostable room server | Encrypted WebSocket                           |

LAN play comes first. The same TypeScript package runs in every row. The relay only forwards messages. It can read the player views it carries but never receives DM-only data.

On desktop, Rust will own sockets, heartbeats and files, and the authority will run in a worker in the app's webview. If the prototype fails its tests, the same package moves to a sidecar process. Tauri's `invoke` needs the page's `window` object, so a worker can't call Rust directly. The prototype must relay those calls through the page and measure the cost.

## Protocol contract

```ts
type ClientMessage =
  | { type: 'hello'; protocol: number; credential: Credential; resume?: Resume }
  | { type: 'command'; commandId: string; name: string; payload: unknown }
  | { type: 'ephemeral'; name: string; payload: unknown };

type ServerMessage =
  | { type: 'welcome'; epoch: string; viewer: Viewer; state: Snapshot | 'resumed' }
  | { type: 'event'; seq: number; name: string; payload: unknown }
  | { type: 'result'; commandId: string; outcome: 'accepted' | Rejection }
  | { type: 'ephemeral'; name: string; payload: unknown }
  | { type: 'closed'; reason: string };

type Resume = { epoch: string; lastSeq: number };
```

- **Identity comes from the connection.** The authority ignores any role or user ID inside a message.
- **Save, then send.** State, event and command ID are saved in one transaction before anyone is told.
- **Safe retries.** A repeated `commandId` changes nothing. It is scoped to the actor and authorized again first, and no earlier result is replayed ([ADR 0011](0011-change-history.md)).
- **`seq` is counted per viewer.** A shared counter would reveal hidden activity through its gaps.
- **Reconnecting** with a known `epoch` and `seq` replays missed events. Otherwise the client gets a new projected snapshot.
- **Ephemeral messages**, such as cursors and drag previews, are limited in rate, may be dropped and are never saved. Dropping a token at the end of a drag is a command.
- **Dice** are rolled only by the authority, with a cryptographic random source.
- **Chat messages** are durable events with an audience, so a whisper is never sent to anyone else.
- Every message is validated and limited in size. Rejections don't explain hidden causes, such as a wall the player can't see.

## Pairing

A single-use, expiring invitation in a QR code or link is exchanged for a revocable reconnect token. The host stores only the token's hash. The DM approves each new device.

## Synchronization is separate

Optional Supabase synchronization copies durable data between devices. It isn't part of a live session. If the same part was edited in two places, both versions are kept and the person chooses, as defined in [ADR 0011](0011-change-history.md). The first release covers a DM's own devices only. Supabase doesn't apply row security to delete events, so content tables won't be published to its Realtime service.

## Limits of plain-HTTP LAN play

Browsers don't trust certificates for private addresses, so the proposed LAN client uses HTTP and WebSocket without encryption.

- **It isn't secure against an active attacker on the network.** They could read traffic, steal a session token, or change the code sent to players. Pairing codes don't prevent this.
- It is for trusted networks only and must never be exposed to the internet. The app must say so where a session starts.
- The page isn't a secure context, so service workers and Web Crypto are unavailable.

## Known risk: a covered or hidden host window

This is likely during play: the DM opens a rulebook over the app. In Phase 0, macOS suspended the whole page about seven seconds after another window fully covered it ([ADR 0006](0006-desktop-shell-and-map-renderer.md)). **With default settings, an authority in the webview would stop responding.**

- Tauri's `backgroundThrottling` setting kept timers running for a covered window in one 15-second test. The prototype must prove it for a whole session, with real traffic.
- The setting was added for WebKit. Windows and Linux need their own answer and are untested.
- The authority must never depend on animation frames or webview timers.
- If any supported system fails, the sidecar process becomes the design.

## To prove before building Phase 3a

- A minimized, hidden or fully covered host stays responsive for an hour on macOS and Windows.
- Eight clients stay under 100 ms at the 95th percentile on a LAN.
- No acknowledged action is lost when the webview or app is killed.
- Phones can join and reconnect over HTTP.
- Partly revealed map tiles can be masked on the host.
