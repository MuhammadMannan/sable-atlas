# 0003: Local storage and portable archives

Status: accepted, 2026-12-24. **Documented only.** Implementation starts in Phase 1, and the types below are contract sketches.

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
  deletedAt?: string;
};

type RecordPart = {
  recordId: string;
  key: string; // opaque to players: a key can be a spoiler
  audience: Audience; // ADR 0004
  data: unknown; // validated by record type
  rev: number;
};
```

## Storage contract

```ts
interface StoragePort {
  get(ids: string[]): Promise<StoredRecord[]>;
  query(query: IndexedQuery): Promise<StoredRecord[]>;
  commit(change: ChangeSet): Promise<CommitResult>;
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
- `commit` is the only write. It applies everything or nothing, checks each expected revision, and records a change-log entry in the same transaction.
- A stale revision returns a conflict. **Nothing is overwritten silently.**
- Interactive transactions aren't exposed. Commands read, compute, then commit.
- `query` supports a fixed set of indexes that both databases implement.
- Expected failures are values: conflict, quota exceeded, corrupt, not found.
- Data migrations are shared TypeScript functions. Table layouts migrate separately on each platform. A backup comes before any migration.
- Asset IDs come from content hashes. Players never receive a hash as permission to read a file.

`StoragePort` returns everything, so only trusted code may hold it. Player-facing code gets the viewer-specific reader from ADR 0004.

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
- Import creates a new campaign by default. Replacing one is explicit and backs it up first. Merging is deferred.
- A player export is built through the viewer-specific reader and contains no change history.

## Consequences

- One contract test suite runs against both databases, including interrupted commits and full storage.
- Browsers can delete stored data, so the app must request persistence and encourage backups.
- Storage works without Supabase. Synchronization is an optional layer on the change log.
