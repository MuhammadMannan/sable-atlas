//! Replaces a damaged device database (docs/adr/0014). It runs only when the person asks.
//!
//! The damaged files are only ever read. SQLite works on copies of them, in the folder of the
//! next number, where the new database is built as well. Until that has its marker, the damaged
//! one stays the current one, so recovery can stop anywhere and start again.

use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;

use super::campaign::{Result, WAIT_FOR_OTHERS};
use super::commands::is_uuid;
use super::contents::{Contents, Rows, Salvaged, salvage_archived, salvage_catalog, salvage_notes};
use super::device::{
    self, Checked, DATABASE, LIFETIME_LOCK, SETUP_LOCK, copy_folder, find_copies, lock,
    open_checked,
};
use super::{faults, files};

/// Holds the working copies of the damaged files until the new database is finished.
const DAMAGED_COPY: &str = "damaged-copy";

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Ready,
    /// The current database is fine, or there is none yet.
    NotDamaged,
    NewerVersion,
    NeedsMigration,
    /// Another copy of the app is starting or recovering, and didn't finish in time.
    Busy,
    /// This or another copy of the app has the database open.
    InUse,
}

/// Keeps every other copy of the app out for as long as it exists.
pub struct Recovery {
    root: PathBuf,
    /// The folder with the next number.
    folder: PathBuf,
    /// The damaged files, and exactly what they held.
    originals: Vec<Original>,
    // Released in the opposite order from taking them.
    _lifetime: File,
    _setup: File,
}

struct Original {
    path: PathBuf,
    /// None if there is no such file.
    bytes: Option<Vec<u8>>,
}

pub struct Begun {
    pub status: Status,
    /// Only for `Status::Ready`.
    pub found: Option<(Recovery, Salvaged)>,
}

impl Recovery {
    /// Takes the locks, copies the damaged files, and reads what is left from the copies.
    pub fn begin(root: &Path, layouts: &[&str], wait: Duration) -> Result<Begun> {
        let refused = |status| {
            Ok(Begun {
                status,
                found: None,
            })
        };
        fs::create_dir_all(root)?;
        let Some(setup) = lock(&root.join(SETUP_LOCK), File::try_lock, wait)? else {
            return refused(Status::Busy);
        };
        let lifetime = root.join(LIFETIME_LOCK);
        let Some(lifetime) = lock(&lifetime, File::try_lock, Duration::ZERO)? else {
            return refused(Status::InUse);
        };
        let (Some(current), highest) = find_copies(root)? else {
            return refused(Status::NotDamaged);
        };
        let damaged = copy_folder(root, current);
        // The same check as at every start. It changes nothing in a damaged database.
        match open_checked(&damaged, layouts.len())? {
            Checked::Refused(device::Status::Damaged) => {}
            Checked::Refused(device::Status::NewerVersion) => {
                return refused(Status::NewerVersion);
            }
            Checked::Refused(_) => return refused(Status::NeedsMigration),
            Checked::Fine(..) => return refused(Status::NotDamaged),
        }

        let folder = copy_folder(root, highest + 1);
        fs::create_dir(&folder)?;
        faults::reached("recovery-folder");
        let originals = copy_files(&damaged, &folder.join(DAMAGED_COPY))?;
        faults::reached("recovery-copied");
        let salvaged = read(&folder.join(DAMAGED_COPY), &originals);
        faults::reached("recovery-read");
        Ok(Begun {
            status: Status::Ready,
            found: Some((
                Self {
                    root: root.to_owned(),
                    folder,
                    originals,
                    _lifetime: lifetime,
                    _setup: setup,
                },
                salvaged,
            )),
        })
    }

    /// Builds the new database, checks it, and makes it the current one as the very last step.
    pub fn finish(self, layouts: &[&str], new_id: &str, contents: &Contents) -> Result<()> {
        if !is_uuid(new_id) {
            return Err("The installation ID isn't valid.".into());
        }
        device::build(&self.root, &self.folder, layouts, new_id, contents)?;
        for Original { path, bytes } in &self.originals {
            if read_if_exists(path)? != *bytes {
                return Err("Another program changed the damaged database.".into());
            }
        }
        // The originals still exist, so it does no harm if this can't be deleted.
        let _ = fs::remove_dir_all(self.folder.join(DAMAGED_COPY));
        device::mark(&self.folder)
    }
}

fn read_if_exists(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Copies the database and its logs without SQLite, which could change them. The shared-memory
/// file is left out, because SQLite rebuilds it.
fn copy_files(from: &Path, to: &Path) -> Result<Vec<Original>> {
    fs::create_dir(to)?;
    let mut originals = Vec::new();
    for suffix in ["", "-wal", "-journal"] {
        let path = files::companion(&from.join(DATABASE), suffix);
        let bytes = read_if_exists(&path)?;
        if let Some(bytes) = &bytes {
            fs::write(files::companion(&to.join(DATABASE), suffix), bytes)?;
        }
        originals.push(Original { path, bytes });
    }
    for (original, suffix) in originals.iter().zip(["", "-wal", "-journal"]) {
        let copy = files::companion(&to.join(DATABASE), suffix);
        if read_if_exists(&original.path)? != original.bytes
            || read_if_exists(&copy)? != original.bytes
        {
            return Err("The damaged database changed while it was copied.".into());
        }
    }
    Ok(originals)
}

/// Reads what is left. Whatever can't be read is counted or marked as incomplete.
fn read(folder: &Path, originals: &[Original]) -> Salvaged {
    let has_log = originals[1..]
        .iter()
        .any(|log| log.bytes.as_ref().is_some_and(|bytes| !bytes.is_empty()));
    let mut salvaged = Salvaged {
        installation_id: None,
        catalog: Rows::none(),
        notes: Rows::none(),
        archived: Rows::none(),
        // SQLite ignores a log from its first damaged part on, and doesn't say so.
        may_miss_recent_changes: has_log || originals[0].bytes.is_none(),
    };
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(connection) = Connection::open_with_flags(folder.join(DATABASE), flags) else {
        return salvaged;
    };
    let _ = connection.busy_timeout(WAIT_FOR_OTHERS);
    salvaged.installation_id = connection
        .query_row("SELECT id FROM installation", [], |row| row.get(0))
        .optional()
        .unwrap_or(None);
    salvaged.catalog = salvage_catalog(&connection);
    salvaged.notes = salvage_notes(&connection);
    salvaged.archived = salvage_archived(&connection);
    salvaged
}

#[cfg(test)]
#[path = "recovery_tests.rs"]
mod tests;
