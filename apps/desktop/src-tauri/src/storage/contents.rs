//! Everything in the device database except its installation row, for recovery (docs/adr/0014).

use std::collections::HashSet;

use rusqlite::types::ValueRef;
use rusqlite::{Connection, Params, Row};
use serde::{Deserialize, Serialize};

use super::campaign::Result;
use super::catalog::{Entry, entry_from};

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Note {
    pub(super) campaign_id: String,
    pub(super) member_id: Option<String>,
    pub(super) last_opened: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Archived {
    pub(super) campaign_id: String,
    pub(super) member_id: String,
    pub(super) archived_at: String,
}

#[derive(Deserialize, Default, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Contents {
    pub catalog: Vec<Entry>,
    pub notes: Vec<Note>,
    pub archived: Vec<Archived>,
}

/// What could be read of a damaged table.
#[derive(Serialize, PartialEq, Debug)]
pub struct Rows<T> {
    pub rows: Vec<T>,
    pub unreadable: usize,
    /// False if reading stopped early somewhere, so rows may be missing without a trace.
    pub complete: bool,
}

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Salvaged {
    pub installation_id: Option<String>,
    pub catalog: Rows<Entry>,
    pub notes: Rows<Note>,
    pub archived: Rows<Archived>,
    pub may_miss_recent_changes: bool,
}

impl Contents {
    pub fn insert(&self, connection: &Connection) -> Result<()> {
        for entry in &self.catalog {
            let details = entry.details.as_ref();
            connection.execute(
                "INSERT INTO catalog (campaign_id, state, name, cover, revisions)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                (
                    &entry.campaign_id,
                    &entry.state,
                    details.and_then(|details| details.name.as_ref()),
                    details.and_then(|details| details.cover.as_ref()),
                    details.map(|details| &details.revisions),
                ),
            )?;
        }
        for note in &self.notes {
            connection.execute(
                "INSERT INTO notes (campaign_id, member_id, last_opened) VALUES (?1, ?2, ?3)",
                (&note.campaign_id, &note.member_id, &note.last_opened),
            )?;
        }
        for row in &self.archived {
            connection.execute(
                "INSERT INTO archived (campaign_id, member_id, archived_at) VALUES (?1, ?2, ?3)",
                (&row.campaign_id, &row.member_id, &row.archived_at),
            )?;
        }
        Ok(())
    }

    /// Whether the database holds exactly these rows.
    pub fn is_saved_in(&self, connection: &Connection) -> bool {
        let mut wanted = self.clone();
        wanted
            .catalog
            .sort_by(|a, b| a.campaign_id.cmp(&b.campaign_id));
        wanted
            .notes
            .sort_by(|a, b| a.campaign_id.cmp(&b.campaign_id));
        let key = |row: &Archived| (row.campaign_id.clone(), row.member_id.clone());
        wanted.archived.sort_by_key(key);
        salvage_catalog(connection) == Rows::whole(wanted.catalog)
            && salvage_notes(connection) == Rows::whole(wanted.notes)
            && salvage_archived(connection) == Rows::whole(wanted.archived)
    }
}

impl<T> Rows<T> {
    fn whole(rows: Vec<T>) -> Self {
        Self {
            rows,
            unreadable: 0,
            complete: true,
        }
    }

    pub fn none() -> Self {
        Self {
            rows: Vec::new(),
            unreadable: 0,
            complete: false,
        }
    }
}

pub fn salvage_catalog(connection: &Connection) -> Rows<Entry> {
    let columns = "campaign_id, state, name, cover, revisions FROM catalog";
    salvage(connection, columns, &["campaign_id"], entry_from)
}

pub fn salvage_notes(connection: &Connection) -> Rows<Note> {
    let columns = "campaign_id, member_id, last_opened FROM notes";
    salvage(connection, columns, &["campaign_id"], |row| {
        Ok(Note {
            campaign_id: row.get(0)?,
            member_id: row.get(1)?,
            last_opened: row.get(2)?,
        })
    })
}

pub fn salvage_archived(connection: &Connection) -> Rows<Archived> {
    let columns = "campaign_id, member_id, archived_at FROM archived";
    salvage(connection, columns, &["campaign_id", "member_id"], |row| {
        Ok(Archived {
            campaign_id: row.get(0)?,
            member_id: row.get(1)?,
            archived_at: row.get(2)?,
        })
    })
}

/// Reads a table from the start. SQLite stops at a damaged page, so after that this reads small
/// ranges from both sides, which reaches everything around the damaged pages.
fn salvage<T>(
    connection: &Connection,
    columns: &str,
    keys: &[&str],
    read: fn(&Row) -> rusqlite::Result<T>,
) -> Rows<T> {
    let query = |condition: &str, direction: &str| {
        let order: Vec<_> = keys
            .iter()
            .map(|key| format!("{key} {direction}"))
            .collect();
        format!("SELECT {columns} {condition} ORDER BY {}", order.join(", "))
    };
    let mut reader = Reader {
        connection,
        read,
        seen: HashSet::new(),
        found: Rows::whole(Vec::new()),
    };
    if reader.reads_to_the_end(&query("", "ASC"), []) {
        return reader.found;
    }
    reader.found.complete = false;
    // Campaign IDs are random, so their first two digits split any table evenly.
    let range = "WHERE campaign_id >= ?1 AND campaign_id < ?2";
    for start in 0..=0xff {
        let limits = [format!("{start:02x}"), format!("{start:02x}g")];
        for direction in ["ASC", "DESC"] {
            reader.reads_to_the_end(&query(range, direction), (&limits[0], &limits[1]));
        }
    }
    reader.found
}

struct Reader<'a, T> {
    connection: &'a Connection,
    read: fn(&Row) -> rusqlite::Result<T>,
    /// The ranges overlap, so the same row comes up more than once.
    seen: HashSet<String>,
    found: Rows<T>,
}

impl<T> Reader<'_, T> {
    fn reads_to_the_end(&mut self, query: &str, params: impl Params) -> bool {
        let Ok(mut statement) = self.connection.prepare_cached(query) else {
            return false;
        };
        let columns = statement.column_count();
        let Ok(mut rows) = statement.query(params) else {
            return false;
        };
        loop {
            match rows.next() {
                Ok(Some(row)) => {
                    let values: Vec<_> = (0..columns)
                        .map(|column| row.get_ref(column).unwrap_or(ValueRef::Null))
                        .collect();
                    if !self.seen.insert(format!("{values:?}")) {
                        continue;
                    }
                    match (self.read)(row) {
                        Ok(value) => self.found.rows.push(value),
                        Err(_) => self.found.unreadable += 1,
                    }
                }
                Ok(None) => return true,
                Err(_) => return false,
            }
        }
    }
}
