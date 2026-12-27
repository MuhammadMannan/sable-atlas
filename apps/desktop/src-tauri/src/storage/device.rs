//! The device database: this installation's ID and change counter, and room for the campaign
//! catalog (docs/adr/0014).
//!
//! It lives in numbered folders. The current one is the highest number that has a completion
//! marker. A copy without a marker was never finished, and is never used.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde::Serialize;

use super::campaign::{Result, WAIT_FOR_OTHERS, configure, is_corrupt, layout_version};
use super::commands::is_uuid;
use super::contents::Contents;
use super::{faults, files};

pub(super) const DATABASE: &str = "device.db";
const MARKER: &str = "complete";
/// Held while finding, creating or opening the database.
pub(super) const SETUP_LOCK: &str = "setup.lock";
/// Shared by every copy of the app while it has the database open. Recovery takes it alone.
pub(super) const LIFETIME_LOCK: &str = "lifetime.lock";
/// Holds one lock file for each campaign that was ever changed here.
const UPDATE_LOCKS: &str = "campaign-locks";
const TABLES: [&str; 4] = ["installation", "catalog", "notes", "archived"];

pub const WAIT_FOR_SETUP: Duration = Duration::from_secs(5);
const LOCK_RETRY: Duration = Duration::from_millis(20);

pub struct Device {
    pub installation_id: String,
    root: PathBuf,
    /// The campaigns this copy of the app is changing. `catalog.rs` looks after them.
    pub(super) updating: HashMap<u32, UpdateLock>,
    pub(super) last_token: u32,
    // Dropped in this order: the database closes before the lock is released.
    pub(super) connection: Connection,
    _lifetime: File,
}

pub(super) struct UpdateLock {
    pub campaign_id: String,
    _file: File,
}

pub struct Opened {
    pub status: Status,
    /// Only for `Status::Open`.
    pub device: Option<Device>,
    /// Whether this made a new database, because there was none.
    pub created: bool,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Open,
    /// Damaged, or its file is gone. Nothing was changed, and no older copy is used instead.
    Damaged,
    NewerVersion,
    /// An older layout. Desktop can't migrate it yet, so it is refused.
    NeedsMigration,
    /// Another copy of the app is starting or recovering, and didn't finish in time.
    Busy,
    BeingRecovered,
}

impl Device {
    /// Opens the current database, or creates the first one with the proposed ID.
    pub fn open(
        root: &Path,
        layouts: &[&str],
        proposed_id: &str,
        wait: Duration,
    ) -> Result<Opened> {
        if !is_uuid(proposed_id) {
            return Err("The installation ID isn't valid.".into());
        }
        let refused = |status| {
            Ok(Opened {
                status,
                device: None,
                created: false,
            })
        };
        fs::create_dir_all(root)?;
        let Some(_setup) = lock(&root.join(SETUP_LOCK), File::try_lock, wait)? else {
            return refused(Status::Busy);
        };
        let lifetime = root.join(LIFETIME_LOCK);
        let Some(lifetime) = lock(&lifetime, File::try_lock_shared, Duration::ZERO)? else {
            return refused(Status::BeingRecovered);
        };
        let (current, highest) = find_copies(root)?;
        let number = match current {
            Some(number) => number,
            None => create(root, highest + 1, layouts, proposed_id)?,
        };
        match open_checked(&copy_folder(root, number), layouts.len())? {
            Checked::Fine(connection, installation_id) => Ok(Opened {
                status: Status::Open,
                device: Some(Self {
                    installation_id,
                    root: root.to_owned(),
                    updating: HashMap::new(),
                    last_token: 0,
                    connection,
                    _lifetime: lifetime,
                }),
                created: current.is_none(),
            }),
            Checked::Refused(status) => refused(status),
        }
    }

    /// Takes the next number, which no other copy of the app can get. It is saved before this
    /// returns. A crash in between only skips a number.
    pub fn take_number(&mut self) -> Result<i64> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute("UPDATE installation SET last_number = last_number + 1", [])?;
        let number =
            transaction.query_row("SELECT last_number FROM installation", [], |row| row.get(0))?;
        transaction.commit()?;
        Ok(number)
    }

    /// The update lock of one campaign, if nobody has it. The caller waits, not this.
    pub(super) fn try_update_lock(&self, campaign_id: &str) -> Result<Option<UpdateLock>> {
        if !is_uuid(campaign_id) {
            return Err("The campaign ID isn't valid.".into());
        }
        let folder = self.root.join(UPDATE_LOCKS);
        fs::create_dir_all(&folder)?;
        let path = folder.join(format!("{campaign_id}.lock"));
        let file = lock(&path, File::try_lock, Duration::ZERO)?;
        Ok(file.map(|file| UpdateLock {
            campaign_id: campaign_id.to_owned(),
            _file: file,
        }))
    }
}

/// Locks a file, which is empty and never deleted. None if someone else kept it too long. The
/// system frees it when the file is dropped or the app dies. A disk without locks is an error.
pub(super) fn lock(
    path: &Path,
    try_lock: fn(&File) -> std::result::Result<(), TryLockError>,
    wait: Duration,
) -> Result<Option<File>> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    let started = Instant::now();
    loop {
        match try_lock(&file) {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::Error(error)) => return Err(error.into()),
            Err(TryLockError::WouldBlock) if started.elapsed() >= wait => return Ok(None),
            Err(TryLockError::WouldBlock) => thread::sleep(LOCK_RETRY),
        }
    }
}

pub(super) fn copy_folder(root: &Path, number: u32) -> PathBuf {
    root.join(format!("device-{number}"))
}

/// The current copy, and the highest number of any copy. If anything can't be read, this fails
/// instead of guessing, so an existing copy is never overlooked.
pub(super) fn find_copies(root: &Path) -> Result<(Option<u32>, u32)> {
    let (mut current, mut highest) = (None, 0);
    for entry in fs::read_dir(root)? {
        let name = entry?.file_name();
        let number = name
            .to_str()
            .and_then(|name| name.strip_prefix("device-"))
            .and_then(|number| number.parse().ok());
        let Some(number) = number else { continue };
        highest = highest.max(number);
        if copy_folder(root, number).join(MARKER).try_exists()? {
            current = current.max(Some(number));
        }
    }
    Ok((current, highest))
}

/// Creates the first copy. The marker comes last, once everything else has been checked and
/// synced, so stopping anywhere leaves a finished copy or an unused one.
fn create(root: &Path, number: u32, layouts: &[&str], installation_id: &str) -> Result<u32> {
    let folder = copy_folder(root, number);
    fs::create_dir(&folder)?;
    faults::reached("device-folder");
    build(
        root,
        &folder,
        layouts,
        installation_id,
        &Contents::default(),
    )?;
    mark(&folder)?;
    Ok(number)
}

/// Builds a database in a copy's folder, closes it, and checks what was really saved.
pub(super) fn build(
    root: &Path,
    folder: &Path,
    layouts: &[&str],
    installation_id: &str,
    contents: &Contents,
) -> Result<()> {
    let path = folder.join(DATABASE);
    let mut connection = Connection::open(&path)?;
    connection.busy_timeout(WAIT_FOR_OTHERS)?;
    configure(&connection)?;
    let transaction = connection.transaction()?;
    for layout in layouts {
        transaction.execute_batch(layout)?;
    }
    transaction.execute(
        "INSERT INTO installation VALUES (1, ?1, 0)",
        [installation_id],
    )?;
    contents.insert(&transaction)?;
    transaction.pragma_update(None, "user_version", i64::try_from(layouts.len())?)?;
    faults::reached("device-uncommitted");
    transaction.commit()?;
    faults::reached("device-committed");
    // Closing moves the log into the database, so the file is complete by itself.
    connection.close().map_err(|(_, error)| error)?;
    if !files::is_missing_or_empty(&files::companion(&path, "-wal"))? {
        return Err("The new device database is still in use.".into());
    }

    match open_checked(folder, layouts.len())? {
        Checked::Fine(connection, saved)
            if saved == installation_id && contents.is_saved_in(&connection) =>
        {
            connection.close().map_err(|(_, error)| error)?;
        }
        _ => return Err("The new device database couldn't be verified.".into()),
    }
    files::sync(&path)?;
    for parent in [Some(folder), Some(root), root.parent()] {
        parent.map_or(Ok(()), files::sync_folder)?;
    }
    faults::reached("device-verified");
    Ok(())
}

/// Makes a built copy the current one.
pub(super) fn mark(folder: &Path) -> Result<()> {
    let marker = folder.join(MARKER);
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&marker)?
        .sync_all()?;
    files::sync_folder(folder)?;
    faults::reached("device-marked");
    Ok(())
}

pub(super) enum Checked {
    Fine(Connection, String),
    Refused(Status),
}

/// Opens a copy that must exist, and checks it before anything can write to it.
pub(super) fn open_checked(folder: &Path, layouts: usize) -> Result<Checked> {
    let path = folder.join(DATABASE);
    if !path.try_exists()? {
        return Ok(Checked::Refused(Status::Damaged));
    }
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    // Closing normally moves the log into the database. That would change a damaged one.
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    connection.busy_timeout(WAIT_FOR_OTHERS)?;
    match inspect(&connection, layouts) {
        Ok(Ok(installation_id)) => {
            configure(&connection)?;
            connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, false)?;
            Ok(Checked::Fine(connection, installation_id))
        }
        Ok(Err(status)) => Ok(Checked::Refused(status)),
        Err(error) if is_corrupt(error.as_ref()) => Ok(Checked::Refused(Status::Damaged)),
        Err(error) => Err(error),
    }
}

/// Returns the installation ID, or why the database can't be used. Only reads.
fn inspect(connection: &Connection, layouts: usize) -> Result<std::result::Result<String, Status>> {
    let version = layout_version(connection)?;
    if version > layouts {
        return Ok(Err(Status::NewerVersion));
    }
    let intact: String = connection.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0))?;
    // A finished copy always has a layout and all its tables.
    if version == 0 || intact != "ok" {
        return Ok(Err(Status::Damaged));
    }
    for table in TABLES {
        let found: bool = connection.query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?1)",
            [table],
            |row| row.get(0),
        )?;
        if !found {
            return Ok(Err(Status::Damaged));
        }
    }
    let id: Option<String> =
        connection.query_row("SELECT max(id) FROM installation", [], |row| row.get(0))?;
    Ok(match id.filter(|id| is_uuid(id)) {
        None => Err(Status::Damaged),
        Some(_) if version < layouts => Err(Status::NeedsMigration),
        Some(id) => Ok(id),
    })
}

#[cfg(test)]
#[path = "device_tests.rs"]
pub(super) mod tests;
