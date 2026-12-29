//! Commands for the storage tests only (`storage-test` feature, never in releases). They
//! block, limit and inspect the real database, which the app's own commands can't do.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::{AppHandle, State};

use super::campaign::{LOCK, Mode, OpenStatus};
use super::commands::{DeviceStorage, OpenedDevice, Storage};
use super::faults;
use super::layout::{DEVICE_LAYOUTS, LAYOUTS};

type Result<T> = std::result::Result<T, String>;

/// Connections of a pretend other program, by campaign.
#[derive(Default)]
pub struct Readers(Mutex<HashMap<String, Connection>>);

/// The test runner's folder. The app must never fall back to real campaigns here.
pub fn folder() -> PathBuf {
    std::env::var_os("SABLE_TEST_DIR")
        .expect("SABLE_TEST_DIR must be set for the storage tests")
        .into()
}

#[tauri::command]
pub fn test_mode() -> Result<String> {
    std::env::var("SABLE_TEST_MODE").map_err(|error| error.to_string())
}

/// Adds a line to the log, for what must be known even if the app is killed next.
#[tauri::command(async)]
pub fn test_log(line: &str) -> Result<()> {
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(folder().join("log.txt"))
        .map_err(|error| error.to_string())?;
    log.write_all(format!("{line}\n").as_bytes())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn test_report(app: AppHandle, report: &str) -> Result<()> {
    let name = std::env::var("SABLE_TEST_REPORT").unwrap_or_else(|_| "report.json".into());
    fs::write(folder().join(name), report).map_err(|error| error.to_string())?;
    app.exit(0);
    Ok(())
}

#[tauri::command(async)]
pub fn test_open(
    storage: State<Storage>,
    campaign: &str,
    extra_layouts: Vec<String>,
    create: bool,
) -> Result<OpenStatus> {
    let released = LAYOUTS.iter().map(ToString::to_string);
    let mode = if create { Mode::Create } else { Mode::Existing };
    storage.open(campaign, released.chain(extra_layouts).collect(), mode)
}

/// Lets the runner stop this copy of the app between two steps of the page.
#[tauri::command(async)]
pub fn test_pause(point: &str) {
    super::faults::reached(point);
}

/// Holds the campaign's lock as another copy of the app does while it looks at the campaign.
#[tauri::command(async)]
pub fn test_look_elsewhere(storage: State<Storage>, campaign: &str, millis: u64) -> Result<()> {
    let lock = fs::File::open(storage.root.join(campaign).join(LOCK))
        .map_err(|error| error.to_string())?;
    lock.try_lock_shared().map_err(|error| error.to_string())?;
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(millis));
        drop(lock);
    });
    Ok(())
}

#[tauri::command]
pub fn test_interrupt(before_write: u32) {
    faults::fail_before(before_write);
}

#[tauri::command(async)]
pub fn test_limit_pages(storage: State<Storage>, campaign: &str, extra: i64) -> Result<()> {
    storage.with(campaign, |open| open.limit_pages(extra))
}

/// Starts or ends a read by another program.
#[tauri::command(async)]
pub fn test_read_elsewhere(
    storage: State<Storage>,
    readers: State<Readers>,
    campaign: &str,
    active: bool,
) -> Result<()> {
    let mut readers = readers.0.lock().map_err(|error| error.to_string())?;
    readers.remove(campaign);
    if active {
        let path = storage.root.join(campaign).join("campaign.db");
        let reader = Connection::open(path).map_err(|error| error.to_string())?;
        reader
            .execute_batch("BEGIN; SELECT count(*) FROM changes;")
            .map_err(|error| error.to_string())?;
        readers.insert(campaign.to_owned(), reader);
    }
    Ok(())
}

/// Puts something that can't be deleted as a file where a migration copy would be. A folder
/// behaves the same on every system.
#[tauri::command(async)]
pub fn test_block_file(storage: State<Storage>, campaign: &str, blocked: bool) -> Result<()> {
    let path = storage.root.join(campaign).join("migration.db");
    let result = if blocked {
        fs::create_dir(path)
    } else {
        fs::remove_dir(path)
    };
    result.map_err(|error| error.to_string())
}

/// Writes what an interrupted migration could leave behind.
#[tauri::command(async)]
pub fn test_leave_copies(storage: State<Storage>, campaign: &str, text: &str) -> Result<()> {
    let folder = storage.root.join(campaign);
    fs::create_dir_all(folder.join("backups"))
        .and_then(|()| fs::write(folder.join("migration.db"), text))
        .and_then(|()| fs::write(folder.join("backups").join("unfinished.db"), text))
        .map_err(|error| error.to_string())
}

/// Everything in the campaign's files as text, with backups listed separately.
#[tauri::command(async)]
pub fn test_raw(storage: State<Storage>, campaign: &str) -> Result<BTreeMap<String, String>> {
    let mut found = BTreeMap::new();
    let folder = storage.root.join(campaign);
    read_files(&folder, &folder, &mut found).map_err(|error| error.to_string())?;
    Ok(found)
}

/// Opens a separate device database, named after `device`.
#[tauri::command(async)]
pub fn test_open_device(
    storage: State<DeviceStorage>,
    device: &str,
    proposed_id: &str,
) -> Result<OpenedDevice> {
    storage.open(&storage.root.join(device), DEVICE_LAYOUTS, proposed_id)
}

/// Changes the first device database behind the app's back.
#[tauri::command(async)]
pub fn test_change_device(storage: State<DeviceStorage>, sql: &str) -> Result<()> {
    Connection::open(storage.root.join("device-1").join("device.db"))
        .and_then(|database| database.execute_batch(sql))
        .map_err(|error| error.to_string())
}

/// Returns once this many copies of the app have called it, so they go on at the same time.
#[tauri::command(async)]
pub fn test_wait_for_others(copies: usize) -> Result<()> {
    test_log("ready")?;
    let log = folder().join("log.txt");
    for _ in 0..6000 {
        let text = fs::read_to_string(&log).map_err(|error| error.to_string())?;
        if text.lines().filter(|line| *line == "ready").count() >= copies {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    Err("the other copies never started".into())
}

fn read_files(
    root: &Path,
    folder: &Path,
    found: &mut BTreeMap<String, String>,
) -> std::io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        if path.is_dir() {
            read_files(root, &path, found)?;
            continue;
        }
        let name = path.strip_prefix(root).unwrap_or(&path);
        let name = name.to_string_lossy().replace('\\', "/");
        // Windows doesn't let anyone read locked files. Neither one holds content.
        if name.ends_with("-shm") || name.ends_with(".lock") {
            continue;
        }
        let bytes = fs::read(&path)?;
        found.insert(name, String::from_utf8_lossy(&bytes).into_owned());
    }
    Ok(())
}
