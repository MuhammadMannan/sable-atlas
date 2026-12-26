//! Finds campaigns and looks at them without opening them for use (docs/adr/0014). Nothing
//! here creates, migrates or changes a campaign.

use std::fs::{self, File, TryLockError};
use std::io::ErrorKind;
use std::path::Path;

use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;

use super::campaign::{DATABASE, LOCK, Result, WAIT_FOR_OTHERS, is_corrupt, layout_version};
use super::commands::is_uuid;

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub campaign_ids: Vec<String>,
    /// Folders that hold a campaign but aren't named after one, such as a copy.
    pub other_folders: Vec<String>,
}

#[derive(Serialize, PartialEq, Debug)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Inspection {
    /// It could be read. `packages/core` decides what it is.
    Read {
        /// The record with the campaign's ID, and every record of the campaign type.
        records: Vec<String>,
        is_empty: bool,
    },
    Missing,
    /// No layout was ever saved in it.
    Empty,
    Damaged,
    NewerVersion,
    OlderVersion,
    InUse,
}

/// Lists the campaigns. If the folder can't be read this fails, so that none seems missing.
pub fn find(root: &Path) -> Result<Found> {
    let mut found = Found::default();
    let folders = match fs::read_dir(root) {
        Ok(folders) => folders,
        // It is made together with the first campaign.
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(found),
        Err(error) => return Err(error.into()),
    };
    for entry in folders {
        let path = entry?.path();
        // If a folder can't be read, it counts as a campaign, because it may be one.
        if !path.is_dir() || !path.join(DATABASE).try_exists().unwrap_or(true) {
            continue;
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        if is_uuid(&name) {
            found.campaign_ids.push(name.into_owned());
        } else {
            found.other_folders.push(name.into_owned());
        }
    }
    found.campaign_ids.sort();
    found.other_folders.sort();
    Ok(found)
}

pub fn inspect(folder: &Path, campaign_id: &str, layouts: usize) -> Result<Inspection> {
    // Opening for use needs this lock alone, so the two never overlap. It is held until this
    // returns. A folder without the file was copied here and never opened.
    let _lock = match File::open(folder.join(LOCK)) {
        Ok(lock) => match lock.try_lock_shared() {
            Ok(()) => Some(lock),
            Err(TryLockError::WouldBlock) => return Ok(Inspection::InUse),
            Err(TryLockError::Error(error)) => return Err(error.into()),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let path = folder.join(DATABASE);
    match fs::metadata(&path) {
        // The app was stopped before it wrote anything.
        Ok(file) if file.len() == 0 => return Ok(Inspection::Empty),
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Inspection::Missing),
        Err(error) => return Err(error.into()),
    }
    // Read-only, but not "immutable", which would ignore changes that are still in the log.
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection = Connection::open_with_flags(path, flags)?;
    // Closing must not tidy up either.
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    connection.busy_timeout(WAIT_FOR_OTHERS)?;
    match read(&connection, campaign_id, layouts) {
        Err(error) if is_corrupt(error.as_ref()) => Ok(Inspection::Damaged),
        result => result,
    }
}

fn read(connection: &Connection, campaign_id: &str, layouts: usize) -> Result<Inspection> {
    let _snapshot = connection.unchecked_transaction()?;
    let version = layout_version(connection)?;
    if version > layouts {
        return Ok(Inspection::NewerVersion);
    }
    if version == 0 {
        return Ok(Inspection::Empty);
    }
    if version < layouts {
        return Ok(Inspection::OlderVersion);
    }
    let tables: i64 = connection.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'records'",
        [],
        |row| row.get(0),
    )?;
    if tables == 0 {
        return Ok(Inspection::Damaged);
    }
    let mut statement =
        connection.prepare("SELECT json FROM records WHERE id = ?1 OR type = 'campaign'")?;
    let records = statement
        .query_map([campaign_id], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let is_empty =
        connection.query_row("SELECT NOT EXISTS (SELECT 1 FROM records)", [], |row| {
            row.get(0)
        })?;
    Ok(Inspection::Read { records, is_empty })
}

#[cfg(test)]
#[path = "inspect_tests.rs"]
mod tests;
