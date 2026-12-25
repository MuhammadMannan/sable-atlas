# Roadmap

**This is the authoritative roadmap.** If another document disagrees with it, this one is right and the other needs fixing.

Phases are in order. Phase 0 is built, and Phase 1 is in progress.

## Phase 0: Foundation

Repository, workspace, web and desktop shells, design tokens, tests, CI, rendering spike and architecture decisions.

## Phase 1: Campaign management

The detailed plan is in [phase-1-plan.md](phase-1-plan.md).

- **Phase 1A: storage and security foundations. Built.** SQLite and IndexedDB behind one interface, change sets, audiences and runtime authorization.
- **Phase 1B: the first recognizable interface. In progress.** Design system, app shell, campaign library, creation, archiving and dashboard. For the DM only.

After Phase 1B:

- Wiki with relationships and backlinks
- Notes, journals and sessions
- A static map view: one image per map, with tokens that open wiki records
- Search, attachments, backups and portable `.sable` exports

**Milestone: first usable alpha.** Unsupported preview builds may be published from here, after the [release checklist](release-checklist.md) passes.

## Phase 2: Map engine and editor

- PixiJS map engine, replacing the static view from Phase 1
- Drawing, layers, grids and markers
- Map hierarchy and floors
- Terrain, walls and doors
- Layers for tokens, and basic fog for local use

## Phase 3: Multiplayer tabletop

### Phase 3a: LAN play

- Prototype first, against the tests in [ADR 0005](adr/0005-session-authority-and-networking.md)
- LAN hosting, player connections and one session authority
- Live session synchronization, reconnection and recovery
- Shared tokens and fog, dice and chat

### Phase 3b: Remote play

- Self-hostable relay. It starts only after LAN play works.

## Phase 4: Characters and combat

- Ruleset adapters, with D&D 5e 2014 and 2024 first
- Character sheets and inventory
- Encounters, initiative and conditions

## Phase 5: AI campaign assistant

- Optional local models and cloud providers
- Campaign retrieval with citations
- Rules assistant and DM tools
- Approval before generated content changes a campaign

## Phase 6: Cloud and advanced features

### Phase 6a: Optional cloud (provisional placement)

- **Supabase synchronization** between a DM's own devices. Needs stable Phase 1 storage.
- **Cloud-hosted sessions** on a room server people can host themselves. Needs the Phase 3b relay.

Both are committed. Only their position is provisional: either can move earlier once what it needs is done, but neither can be dropped or left until after Phase 7.

### Phase 6b: Advanced features

- Procedural maps and dynamic lighting
- Quests, travel, calendar and bestiary
- Audio and soundboards
- Asset packs
- Pathfinder 2e, other systems and homebrew

## Phase 7: Public release

- Security audit and performance work
- Accessibility audit
- Signing, distribution and license review
- Documentation and community contributions

## Commitments that must not be dropped

| Commitment                        | Phase           | Needs first            |
| --------------------------------- | --------------- | ---------------------- |
| Chat                              | 3a              | Session authority      |
| Remote relay                      | 3b              | Working LAN play       |
| Optional Supabase synchronization | 6a, provisional | Stable Phase 1 storage |
| Cloud-hosted sessions             | 6a, provisional | Phase 3b relay         |

Local features never depend on any of these.

## Deferred until there is a need

CRDTs, embeddings, third-party code plugins and public infrastructure run by the project. Cloud-hosted sessions remain committed: people must be able to host them themselves.
