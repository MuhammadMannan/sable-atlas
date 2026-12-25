//! The table layout, by version. `user_version` in the database holds the current one.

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
