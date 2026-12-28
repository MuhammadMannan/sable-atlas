use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::config::DbConfig;
use rusqlite::{
    Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};

use super::{faults, files};

pub(super) const DATABASE: &str = "campaign.db";
const MIGRATION_COPY: &str = "migration.db";
const BACKUPS: &str = "backups";
const UNFINISHED_BACKUP: &str = "unfinished.db";
pub(super) const LOCK: &str = "campaign.lock";
pub(super) const WAIT_FOR_OTHERS: Duration = Duration::from_secs(2);

pub(super) type Error = Box<dyn std::error::Error + Send + Sync>;
pub(super) type Result<T> = std::result::Result<T, Error>;

/// One open campaign folder. It holds the only connection the app has to that database, so
/// the app itself never reads while something is being erased.
pub struct Campaign {
    folder: PathBuf,
    layouts: Vec<String>,
    connection: Connection,
    /// True while `connection` is the migrated copy, waiting for its content to be checked.
    migrating: bool,
    /// Keeps a second copy of the app out. The system frees it even after a crash.
    _lock: File,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum OpenStatus {
    Open,
    /// Migrated, but not in use until its content is checked.
    Migrated,
    MigrationFailed,
    NewerVersion,
    /// Damaged. It was left as it is.
    Corrupt,
    /// Another copy of the app has it open, or is looking at it.
    InUse,
    /// This copy of the app has it open already. Closing this opening must not end that one.
    AlreadyOpen,
    /// There is none, and it was only to be opened. Nothing was created.
    Missing,
    /// No campaign was ever saved in it: no records and no history. It was left as it is.
    Empty,
    /// There is one, and it was only to be created.
    Exists,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Mode {
    /// Makes the folder and a database without content. Refuses if there is a database.
    Create,
    /// Creates neither.
    Existing,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Needed {
    command: String,
    records: Vec<String>,
    changes_to: Vec<String>,
    changes_checking: Vec<String>,
    changes: Vec<String>,
}

#[derive(Serialize)]
pub struct Loaded {
    /// Position of the newest change. Saving is refused if it has moved.
    position: i64,
    command: Option<StoredCommand>,
    records: Vec<String>,
    /// Oldest first.
    changes: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredCommand {
    change_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Writes {
    position: i64,
    records: Vec<RecordRow>,
    changes: Vec<ChangeRow>,
    commands: Vec<CommandRow>,
    /// The change ID, if it permanently deletes something.
    erasure: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RecordRow {
    id: String,
    r#type: Option<String>,
    json: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChangeRow {
    id: String,
    record_ids: Vec<String>,
    checked_ids: Vec<String>,
    json: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommandRow {
    key: String,
    change_id: Option<String>,
}

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum SaveStatus {
    Saved,
    /// Something was saved since loading. Nothing changed; load and decide again.
    Moved,
    Full,
}

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "kebab-case")]
pub enum Cleanup {
    Finished,
    /// Another program is reading the database, so old copies can't be cleared.
    DatabaseInUse,
    FileNotDeleted,
}

impl Campaign {
    /// Opens or creates a campaign folder, and migrates its database if needed. A campaign is
    /// returned only for `Open` and `Migrated`.
    ///
    /// **It only finds out whether the database is intact.** It doesn't compare records with
    /// their history, as the browser does (docs/adr/0003).
    pub fn open(
        folder: &Path,
        layouts: Vec<String>,
        mode: Mode,
    ) -> Result<(OpenStatus, Option<Self>)> {
        if mode == Mode::Create {
            fs::create_dir_all(folder)?;
        } else {
            faults::reached("open-looking");
            // Before the lock, because taking it can create its file.
            if !exists(folder)? {
                return Ok((OpenStatus::Missing, None));
            }
            faults::reached("open-found");
        }
        let lock = match OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(folder.join(LOCK))
        {
            // The folder was removed meanwhile. This never makes it again.
            Err(error) if error.kind() == ErrorKind::NotFound && mode == Mode::Existing => {
                return Ok((OpenStatus::Missing, None));
            }
            result => result?,
        };
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Ok((OpenStatus::InUse, None)),
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }
        // Now that nobody else can create or open it.
        match (mode, exists(folder)?) {
            (Mode::Create, true) => return Ok((OpenStatus::Exists, None)),
            (Mode::Existing, false) => return Ok((OpenStatus::Missing, None)),
            _ => {}
        }
        match Self::open_locked(folder, layouts, lock, mode) {
            Err(error) if is_corrupt(error.as_ref()) => Ok((OpenStatus::Corrupt, None)),
            result => result,
        }
    }

    fn open_locked(
        folder: &Path,
        layouts: Vec<String>,
        lock: File,
        mode: Mode,
    ) -> Result<(OpenStatus, Option<Self>)> {
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        flags.set(OpenFlags::SQLITE_OPEN_CREATE, mode == Mode::Create);
        let mut connection = Connection::open_with_flags(folder.join(DATABASE), flags)?;
        connection.busy_timeout(WAIT_FOR_OTHERS)?;
        let version = layout_version(&connection)?;
        if version > layouts.len() {
            // Even tidying up on close would change files a newer app owns.
            connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
            return Ok((OpenStatus::NewerVersion, None));
        }
        if !is_intact(&connection)? {
            return Ok((OpenStatus::Corrupt, None));
        }
        if mode == Mode::Existing && (version == 0 || is_empty(&connection)?) {
            connection.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
            return Ok((OpenStatus::Empty, None));
        }
        configure(&connection)?;
        if version == 0 {
            apply_layouts(&mut connection, &layouts, 0)?;
        }
        let mut campaign = Self {
            folder: folder.to_owned(),
            layouts,
            connection,
            migrating: false,
            _lock: lock,
        };
        if version == 0 || version == campaign.layouts.len() {
            // Finishes what a crash interrupted. If it can't, the task stays for later.
            let _ = campaign.clear_wal();
            let _ = campaign.clean_up();
            let _ = campaign.remove_unfinished_copies();
            return Ok((OpenStatus::Open, Some(campaign)));
        }
        campaign.back_up(version)?;
        match campaign.migrate_copy(version) {
            Ok(()) => Ok((OpenStatus::Migrated, Some(campaign))),
            Err(_) => {
                campaign.discard();
                Ok((OpenStatus::MigrationFailed, None))
            }
        }
    }

    pub fn is_migrating(&self) -> bool {
        self.migrating
    }

    // --- Reading ---------------------------------------------------------------------------

    pub fn records(&self, ids: &[String]) -> Result<Vec<String>> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT json FROM records WHERE id = ?1")?;
        let mut records = Vec::new();
        for id in ids {
            records.extend(statement.query_row([id], |row| row.get(0)).optional()?);
        }
        Ok(records)
    }

    pub fn query(&self, of_type: Option<&str>) -> Result<Vec<String>> {
        let mut statement = self
            .connection
            .prepare_cached("SELECT json FROM records WHERE ?1 IS NULL OR type = ?1 ORDER BY id")?;
        let rows = statement.query_map([of_type], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn history(&self, record_id: &str) -> Result<Vec<String>> {
        let mut changes = BTreeMap::new();
        self.changes_of(record_id, false, &mut changes)?;
        Ok(changes.into_values().collect())
    }

    /// Every record that a change wrote to, for checking a migration.
    pub fn changed_records(&self) -> Result<Vec<String>> {
        let mut statement = self
            .connection
            .prepare("SELECT DISTINCT record_id FROM change_records WHERE checked = 0")?;
        let rows = statement.query_map([], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn changes_of(
        &self,
        record_id: &str,
        checked: bool,
        changes: &mut BTreeMap<i64, String>,
    ) -> Result<()> {
        let mut statement = self.connection.prepare_cached(
            "SELECT position, json FROM change_records JOIN changes USING (position)
             WHERE record_id = ?1 AND checked = ?2",
        )?;
        let rows =
            statement.query_map((record_id, checked), |row| Ok((row.get(0)?, row.get(1)?)))?;
        for row in rows {
            let (position, json) = row?;
            changes.insert(position, json);
        }
        Ok(())
    }

    /// Loads what deciding on a change needs, all from the same moment.
    pub fn load(&self, needed: &Needed) -> Result<Loaded> {
        let _snapshot = self.connection.unchecked_transaction()?;
        let position = newest_position(&self.connection)?;
        let command = self
            .connection
            .prepare_cached("SELECT change_id FROM commands WHERE key = ?1")?
            .query_row([&needed.command], |row| {
                Ok(StoredCommand {
                    change_id: row.get(0)?,
                })
            })
            .optional()?;

        let mut changes = BTreeMap::new();
        for record_id in &needed.changes_to {
            self.changes_of(record_id, false, &mut changes)?;
        }
        for record_id in &needed.changes_checking {
            self.changes_of(record_id, true, &mut changes)?;
        }
        let of_command = command.as_ref().and_then(|found| found.change_id.as_ref());
        let mut by_id = self
            .connection
            .prepare_cached("SELECT position, json FROM changes WHERE id = ?1")?;
        for id in needed.changes.iter().chain(of_command) {
            let found = by_id
                .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;
            changes.extend(found);
        }
        Ok(Loaded {
            position,
            command,
            records: self.records(&needed.records)?,
            changes: changes.into_values().collect(),
        })
    }

    // --- Writing ---------------------------------------------------------------------------

    /// Saves everything or nothing. The caller decided on the data as of `writes.position`.
    pub fn save(&mut self, writes: &Writes) -> Result<SaveStatus> {
        if self.migrating {
            return Err("The migrated campaign hasn't been checked yet.".into());
        }
        if writes.erasure.is_some() && files::companion(&self.database(), "-journal").exists() {
            // Old content could stay in it. SQLite removes it when the campaign is reopened.
            return Err("An unfinished journal must be recovered before erasing.".into());
        }
        let result = self.save_in_transaction(writes);
        faults::save_ended();
        match result {
            Ok(SaveStatus::Saved) => {
                if writes.erasure.is_some() {
                    faults::reached("erase-saved");
                    // The content is erased and saved. What is left stays as a task.
                    let _ = self.clean_up();
                }
                Ok(SaveStatus::Saved)
            }
            Err(error) if error.sqlite_error_code() == Some(ErrorCode::DiskFull) => {
                Ok(SaveStatus::Full)
            }
            result => Ok(result?),
        }
    }

    fn save_in_transaction(&mut self, writes: &Writes) -> rusqlite::Result<SaveStatus> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if newest_position(&transaction)? != writes.position {
            return Ok(SaveStatus::Moved);
        }
        // One row at a time, so SQLite needs no statement journal, which could keep old
        // content in a temporary file.
        for change in &writes.changes {
            faults::before_write()?;
            save_change(&transaction, change)?;
        }
        for command in &writes.commands {
            faults::before_write()?;
            transaction
                .prepare_cached(
                    "INSERT INTO commands (key, change_id) VALUES (?1, ?2)
                     ON CONFLICT (key) DO UPDATE SET change_id = excluded.change_id",
                )?
                .execute((&command.key, &command.change_id))?;
        }
        for record in &writes.records {
            faults::before_write()?;
            transaction
                .prepare_cached(
                    "INSERT INTO records (id, type, json) VALUES (?1, ?2, ?3)
                     ON CONFLICT (id) DO UPDATE SET type = excluded.type, json = excluded.json",
                )?
                .execute((&record.id, &record.r#type, &record.json))?;
        }
        if let Some(change_id) = &writes.erasure {
            faults::before_write()?;
            transaction.execute("INSERT INTO cleanup_tasks VALUES (?1)", [change_id])?;
        }
        faults::before_write()?;
        if writes.erasure.is_some() {
            faults::reached("erase-uncommitted");
        }
        transaction.commit()?;
        Ok(SaveStatus::Saved)
    }

    // --- Cleaning up after permanent deletion ----------------------------------------------

    /// Removes old copies of erased content. Safe to repeat, and to stop at any point: the
    /// task is removed only after everything else is done.
    pub fn clean_up(&self) -> Result<Cleanup> {
        let tasks: i64 =
            self.connection
                .query_row("SELECT count(*) FROM cleanup_tasks", [], |row| row.get(0))?;
        if tasks == 0 {
            return Ok(Cleanup::Finished);
        }
        if !self.clear_wal()? {
            return Ok(Cleanup::DatabaseInUse);
        }
        faults::reached("erase-wal-cleared");
        if self.remove_unfinished_copies().is_err() {
            return Ok(Cleanup::FileNotDeleted);
        }
        faults::reached("erase-files-removed");
        self.connection.execute("DELETE FROM cleanup_tasks", [])?;
        faults::reached("erase-task-removed");
        if !self.clear_wal()? {
            // Only the finished task is left in it, but the procedure isn't complete.
            return Ok(Cleanup::DatabaseInUse);
        }
        Ok(Cleanup::Finished)
    }

    /// Moves everything into the database and empties the write-ahead log. False if another
    /// program's reading kept it from finishing.
    fn clear_wal(&self) -> Result<bool> {
        let blocked: bool =
            self.connection
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
        Ok(!blocked && files::is_missing_or_empty(&files::companion(&self.database(), "-wal"))?)
    }

    /// Removes what an interrupted migration left. Finished backups stay.
    fn remove_unfinished_copies(&self) -> Result<()> {
        let backup = self.folder.join(BACKUPS).join(UNFINISHED_BACKUP);
        for copy in [self.folder.join(MIGRATION_COPY), backup] {
            for path in files::with_companions(&copy) {
                files::remove(&path)?;
            }
        }
        Ok(())
    }

    // --- Migrating -------------------------------------------------------------------------

    /// Keeps a copy of the campaign as it was before the migration, and checks it.
    fn back_up(&self, version: usize) -> Result<()> {
        let backups = self.folder.join(BACKUPS);
        fs::create_dir_all(&backups)?;
        let unfinished = backups.join(UNFINISHED_BACKUP);
        self.copy_to(&unfinished)?;
        let copy = Connection::open(&unfinished)?;
        if layout_version(&copy)? != version || !is_intact(&copy)? {
            return Err("The backup is damaged.".into());
        }
        copy.close().map_err(|(_, error)| error)?;
        let name = format!("before-layout-{}.db", version + 1);
        files::replace(&unfinished, &backups.join(name))?;
        faults::reached("migration-backed-up");
        Ok(())
    }

    fn copy_to(&self, path: &Path) -> Result<()> {
        for old in files::with_companions(path) {
            files::remove(&old)?;
        }
        let target = path.to_str().ok_or("The path isn't valid Unicode.")?;
        self.connection.execute("VACUUM INTO ?1", [target])?;
        files::sync(path)?;
        Ok(())
    }

    /// Migrates a copy and switches this campaign to it. The original isn't touched.
    fn migrate_copy(&mut self, version: usize) -> Result<()> {
        let path = self.folder.join(MIGRATION_COPY);
        self.copy_to(&path)?;
        faults::reached("migration-copied");
        let mut copy = Connection::open(&path)?;
        copy.busy_timeout(WAIT_FOR_OTHERS)?;
        configure(&copy)?;
        apply_layouts(&mut copy, &self.layouts, version)?;
        if !is_intact(&copy)? {
            return Err("The migrated copy is damaged.".into());
        }
        faults::reached("migration-applied");
        self.connection = copy;
        self.migrating = true;
        Ok(())
    }

    /// Puts the checked copy in place of the original, or throws it away.
    pub fn finish_migration(self, accept: bool) -> Result<(OpenStatus, Option<Self>)> {
        if !self.migrating {
            return Err("No migration is waiting.".into());
        }
        if !accept {
            self.discard();
            return Ok((OpenStatus::MigrationFailed, None));
        }
        let (folder, layouts) = (self.folder.clone(), self.layouts.clone());
        let (database, copy) = (self.database(), folder.join(MIGRATION_COPY));
        let Self {
            connection, _lock, ..
        } = self;
        connection.close().map_err(|(_, error)| error)?;
        // A log left beside either file would be applied to the wrong database.
        for file in [&database, &copy] {
            let wal = files::companion(file, "-wal");
            if !files::is_missing_or_empty(&wal)? {
                return Err("Another program is using the campaign.".into());
            }
            files::remove(&wal)?;
            files::remove(&files::companion(file, "-shm"))?;
        }
        files::sync(&copy)?;
        faults::reached("migration-accepted");
        files::replace(&copy, &database)?;
        faults::reached("migration-switched");
        Self::open_locked(&folder, layouts, _lock, Mode::Existing)
    }

    /// Closes a failed migration and removes its copy. The original stays as it was.
    fn discard(self) {
        let copy = self.folder.join(MIGRATION_COPY);
        drop(self.connection);
        for path in files::with_companions(&copy) {
            // If this fails, the next time the campaign opens tries again.
            let _ = files::remove(&path);
        }
    }

    fn database(&self) -> PathBuf {
        self.folder.join(DATABASE)
    }
}

#[cfg(feature = "storage-test")]
impl Campaign {
    /// Leaves room for only this many more pages, so SQLite itself reports a full disk.
    pub fn limit_pages(&self, extra: i64) -> Result<()> {
        let pages: i64 = self
            .connection
            .query_row("PRAGMA page_count", [], |row| row.get(0))?;
        self.connection.query_row(
            &format!("PRAGMA max_page_count = {}", pages + extra),
            [],
            |_| Ok(()),
        )?;
        Ok(())
    }
}

/// Whether the folder has a database. An error is never taken for "no".
fn exists(folder: &Path) -> Result<bool> {
    Ok(folder.join(DATABASE).try_exists()?)
}

/// Whether nothing was ever saved: no records and no history.
pub(super) fn is_empty(connection: &Connection) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM records) AND NOT EXISTS (SELECT 1 FROM changes)",
        [],
        |row| row.get(0),
    )?)
}

fn save_change(transaction: &Transaction, change: &ChangeRow) -> rusqlite::Result<()> {
    let updated = transaction
        .prepare_cached("UPDATE changes SET json = ?2 WHERE id = ?1")?
        .execute((&change.id, &change.json))?;
    if updated > 0 {
        return Ok(());
    }
    transaction
        .prepare_cached("INSERT INTO changes (id, json) VALUES (?1, ?2)")?
        .execute((&change.id, &change.json))?;
    let position = transaction.last_insert_rowid();
    let written = change.record_ids.iter().map(|id| (id, false));
    let checked = change.checked_ids.iter().map(|id| (id, true));
    for (record_id, is_checked) in written.chain(checked) {
        transaction
            .prepare_cached("INSERT INTO change_records VALUES (?1, ?2, ?3)")?
            .execute((record_id, is_checked, position))?;
    }
    Ok(())
}

fn newest_position(connection: &Connection) -> rusqlite::Result<i64> {
    connection.query_row(
        "SELECT coalesce(max(position), 0) FROM changes",
        [],
        |row| row.get(0),
    )
}

/// Settings every connection needs before it writes anything.
pub(super) fn configure(connection: &Connection) -> Result<()> {
    // Overwrites deleted content with zeros, from the first write on.
    let secure: i64 = connection.query_row("PRAGMA secure_delete = ON", [], |row| row.get(0))?;
    let journal: String =
        connection.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if secure != 1 || journal != "wal" {
        return Err("SQLite refused a required setting.".into());
    }
    connection.pragma_update(None, "synchronous", "FULL")?;
    // macOS confirms ordinary syncs before the data is really on the disk.
    connection.pragma_update(None, "fullfsync", true)?;
    connection.pragma_update(None, "checkpoint_fullfsync", true)?;
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    connection.pragma_update(None, "trusted_schema", false)?;
    Ok(())
}

pub(super) fn layout_version(connection: &Connection) -> Result<usize> {
    let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    Ok(usize::try_from(version)?)
}

fn apply_layouts(connection: &mut Connection, layouts: &[String], from: usize) -> Result<()> {
    let transaction = connection.transaction()?;
    for layout in &layouts[from..] {
        transaction.execute_batch(layout)?;
    }
    transaction.pragma_update(None, "user_version", i64::try_from(layouts.len())?)?;
    transaction.commit()?;
    Ok(())
}

fn is_intact(connection: &Connection) -> rusqlite::Result<bool> {
    let result: String = connection.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
    Ok(result == "ok")
}

pub(super) fn is_corrupt(error: &(dyn std::error::Error + Send + Sync + 'static)) -> bool {
    error
        .downcast_ref::<rusqlite::Error>()
        .and_then(rusqlite::Error::sqlite_error_code)
        .is_some_and(|code| matches!(code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase))
}

#[cfg(test)]
#[path = "campaign_tests.rs"]
mod tests;
