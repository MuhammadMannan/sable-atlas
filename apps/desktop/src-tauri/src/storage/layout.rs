//! The table layouts, by version. `user_version` in the database holds the current one.

/// The nth entry creates layout version n. Never change one that has been released.
///
/// The content is JSON that only `packages/core` reads. The other columns repeat its IDs and
/// record type for lookups.
pub const LAYOUTS: &[&str] = &["
    CREATE TABLE records (
        id TEXT PRIMARY KEY,
        type TEXT,
        json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX records_by_type ON records (type);

    -- `position` is this device's own order. Every save adds one change.
    CREATE TABLE changes (
        position INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        json TEXT NOT NULL
    ) STRICT;

    -- The records a change wrote to, or only relied on (`checked` is 1).
    CREATE TABLE change_records (
        record_id TEXT NOT NULL,
        checked INTEGER NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (record_id, checked, position)
    ) STRICT, WITHOUT ROWID;

    -- No change ID means that the command's content was permanently deleted.
    CREATE TABLE commands (
        key TEXT PRIMARY KEY,
        change_id TEXT
    ) STRICT, WITHOUT ROWID;

    -- Permanent deletions whose old copies aren't cleaned up yet.
    CREATE TABLE cleanup_tasks (
        change_id TEXT PRIMARY KEY
    ) STRICT, WITHOUT ROWID;
"];

/// The same for the device database (ADR 0014). There is no way to migrate it yet, so it may
/// not get a second entry before desktop has a backup and migration for it.
pub const DEVICE_LAYOUTS: &[&str] = &["
    -- One row. The ID and the number are only ever replaced together.
    CREATE TABLE installation (
        only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
        id TEXT NOT NULL,
        last_number INTEGER NOT NULL CHECK (last_number >= 0)
    ) STRICT;

    -- An index of the campaigns, which can be rebuilt from them. `revisions` is JSON and says
    -- what the name and cover were copied from.
    CREATE TABLE catalog (
        campaign_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('creating', 'check', 'ready')),
        name TEXT,
        cover TEXT,
        revisions TEXT
    ) STRICT, WITHOUT ROWID;

    -- What this device remembers about a campaign. The member gives no rights.
    CREATE TABLE notes (
        campaign_id TEXT PRIMARY KEY,
        member_id TEXT,
        last_opened TEXT
    ) STRICT, WITHOUT ROWID;

    -- An empty member means everyone who uses this installation.
    CREATE TABLE archived (
        campaign_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        archived_at TEXT NOT NULL,
        PRIMARY KEY (campaign_id, member_id)
    ) STRICT, WITHOUT ROWID;
"];
