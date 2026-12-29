//! What needs prepared or damaged files. The rest runs in the real app.

use super::*;
use crate::storage::layout::DEVICE_LAYOUTS;

pub(in crate::storage) const FIRST: &str = "0b9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f60";
pub(in crate::storage) const SECOND: &str = "1c9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f61";
pub(in crate::storage) const NO_WAIT: Duration = Duration::ZERO;

pub(in crate::storage) struct Folder(pub PathBuf);

impl Folder {
    pub fn new(name: &str) -> Self {
        let name = format!("sable-device-{}-{name}", std::process::id());
        let path = std::env::temp_dir().join(name);
        let _ = fs::remove_dir_all(&path);
        Self(path)
    }

    /// A folder whose first copy has given out two numbers.
    pub fn used(name: &str) -> Self {
        let folder = Self::new(name);
        let mut device = folder.open(FIRST).device.unwrap();
        assert_eq!(device.take_number().unwrap(), 1);
        assert_eq!(device.take_number().unwrap(), 2);
        folder
    }

    pub fn open(&self, id: &str) -> Opened {
        Device::open(&self.0, DEVICE_LAYOUTS, id, NO_WAIT).unwrap()
    }

    pub fn copy(&self, number: u32) -> PathBuf {
        copy_folder(&self.0, number)
    }

    pub fn database(&self) -> PathBuf {
        self.copy(1).join(DATABASE)
    }

    /// Every file and its content, except the ones SQLite and the locks always rebuild.
    pub fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
        let mut found = Vec::new();
        let mut folders = vec![self.0.clone()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder).unwrap() {
                let path = entry.unwrap().path();
                let name = path.to_string_lossy().into_owned();
                if path.is_dir() {
                    folders.push(path);
                } else if !name.ends_with(".lock") && !name.ends_with("-shm") {
                    found.push((path.clone(), fs::read(path).unwrap()));
                }
            }
        }
        found.sort();
        found
    }

    /// Opening must give this status and leave every file as it was.
    fn refuses(&self, status: Status, what: &str) {
        let before = self.files();
        for _ in 0..2 {
            let opened = self.open(SECOND);
            assert_eq!(opened.status, status, "{what}");
            assert!(opened.device.is_none() && !opened.created, "{what}");
        }
        let after: Vec<_> = self
            .files()
            .into_iter()
            // Reading a database can leave an empty log beside it.
            .filter(|(path, bytes)| {
                before.iter().any(|(known, _)| known == path) || !bytes.is_empty()
            })
            .collect();
        assert!(before == after, "{what} changed a file");
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn keeps_its_id_and_never_repeats_a_number() {
    let folder = Folder::used("reopen");
    let opened = folder.open(SECOND);
    let mut device = opened.device.unwrap();
    assert!(!opened.created);
    assert_eq!(device.installation_id, FIRST);
    // Several copies of the app may have it open.
    let mut other = folder.open(SECOND).device.unwrap();
    assert_eq!(other.take_number().unwrap(), 3);
    assert_eq!(device.take_number().unwrap(), 4);
}

#[test]
fn a_finished_copy_needs_no_log() {
    let folder = Folder::new("no-log");
    drop(folder.open(FIRST).device.unwrap());
    let alone = Folder::new("no-log-alone");
    fs::create_dir_all(alone.copy(1)).unwrap();
    fs::copy(folder.database(), alone.database()).unwrap();
    File::create(alone.copy(1).join(MARKER)).unwrap();
    assert_eq!(alone.open(SECOND).device.unwrap().installation_id, FIRST);
}

#[test]
fn damage_is_reported_and_changes_nothing() {
    type Damage = (&'static str, fn(&Path));
    let damage: [Damage; 6] = [
        ("garbage", |path| {
            fs::write(path, "not a database".repeat(1000)).unwrap();
        }),
        ("an empty file", |path| fs::write(path, "").unwrap()),
        ("a missing file", |path| fs::remove_file(path).unwrap()),
        ("a truncated file", |path| {
            let half = fs::metadata(path).unwrap().len() / 2;
            let file = OpenOptions::new().write(true).open(path).unwrap();
            file.set_len(half).unwrap();
        }),
        ("a lost row", |path| {
            let database = Connection::open(path).unwrap();
            database.execute("DELETE FROM installation", []).unwrap();
        }),
        ("a lost table", |path| {
            let database = Connection::open(path).unwrap();
            database.execute("DROP TABLE archived", []).unwrap();
        }),
    ];
    for (what, action) in damage {
        let folder = Folder::used(&format!("damaged-{}", what.replace(' ', "-")));
        action(&folder.database());
        folder.refuses(Status::Damaged, what);
    }
}

#[test]
fn a_damaged_database_keeps_its_unmerged_log() {
    let folder = Folder::used("damaged-log");
    let path = folder.database();
    let source = folder.0.join("source.db");
    fs::copy(&path, &source).unwrap();
    let writer = Connection::open(&source).unwrap();
    writer
        .execute("UPDATE installation SET last_number = 9", [])
        .unwrap();
    // Copied while it is open, so the last change is only in the log.
    for (from, to) in files::with_companions(&source)
        .iter()
        .zip(files::with_companions(&path))
    {
        if from.exists() && !from.to_string_lossy().ends_with("-shm") {
            fs::copy(from, to).unwrap();
        }
    }
    drop(writer);
    let log = files::companion(&path, "-wal");
    assert!(!files::is_missing_or_empty(&log).unwrap());
    let mut bytes = fs::read(&path).unwrap();
    // The second page is the installation table.
    bytes[4096..4200].fill(0xff);
    bytes[8192..8300].fill(0xff);
    fs::write(&path, bytes).unwrap();
    folder.refuses(Status::Damaged, "damage beside a log");
    assert!(!files::is_missing_or_empty(&log).unwrap());
}

#[test]
fn another_layout_is_refused_and_changes_nothing() {
    let folder = Folder::used("newer");
    let database = Connection::open(folder.database()).unwrap();
    database.pragma_update(None, "user_version", 2).unwrap();
    drop(database);
    folder.refuses(Status::NewerVersion, "a newer layout");

    // A second layout exists only here. Desktop has no migration for this database.
    let folder = Folder::used("older");
    let layouts = [DEVICE_LAYOUTS[0], "CREATE TABLE extra (id TEXT) STRICT;"];
    let before = folder.files();
    let opened = Device::open(&folder.0, &layouts, SECOND, NO_WAIT).unwrap();
    assert_eq!(opened.status, Status::NeedsMigration);
    assert!(
        before
            .iter()
            .all(|(path, bytes)| fs::read(path).unwrap() == *bytes)
    );
    assert_eq!(DEVICE_LAYOUTS.len(), 1, "released layouts");
}

#[test]
fn an_unfinished_copy_is_never_used_and_its_number_never_reused() {
    let folder = Folder::used("unfinished");
    let unfinished = folder.copy(5);
    fs::create_dir(&unfinished).unwrap();
    fs::copy(folder.database(), unfinished.join(DATABASE)).unwrap();
    assert_eq!(folder.open(SECOND).device.unwrap().installation_id, FIRST);

    fs::remove_file(folder.copy(1).join(MARKER)).unwrap();
    let opened = folder.open(SECOND);
    assert!(opened.created);
    assert_eq!(opened.device.unwrap().installation_id, SECOND);
    assert!(folder.copy(6).join(MARKER).exists());
    assert!(folder.database().exists() && unfinished.join(DATABASE).exists());
}

#[test]
fn never_falls_back_to_an_older_copy() {
    let folder = Folder::used("fallback");
    fs::create_dir(folder.copy(2)).unwrap();
    File::create(folder.copy(2).join(MARKER)).unwrap();
    folder.refuses(Status::Damaged, "a lost current copy");
    fs::write(folder.copy(2).join(DATABASE), "damaged").unwrap();
    folder.refuses(Status::Damaged, "a damaged current copy");
}

#[test]
fn numbers_are_compared_as_numbers() {
    let folder = Folder::used("order");
    fs::remove_file(folder.copy(1).join(MARKER)).unwrap();
    fs::rename(folder.copy(1), folder.copy(9)).unwrap();
    fs::create_dir(folder.copy(10)).unwrap();
    create(&folder.0, 11, DEVICE_LAYOUTS, SECOND).unwrap();
    File::create(folder.copy(9).join(MARKER)).unwrap();
    assert_eq!(folder.open(FIRST).device.unwrap().installation_id, SECOND);
}

#[test]
fn locks_are_respected_and_released() {
    let folder = Folder::used("locks");
    let hold = |name: &str| File::create(folder.0.join(name)).unwrap();

    let setup = hold(SETUP_LOCK);
    setup.lock().unwrap();
    folder.refuses(Status::Busy, "while another copy starts");
    let started = Instant::now();
    let wait = Duration::from_millis(200);
    let opened = Device::open(&folder.0, DEVICE_LAYOUTS, SECOND, wait).unwrap();
    assert_eq!(opened.status, Status::Busy);
    assert!(started.elapsed() >= wait);
    // It waits for a copy that finishes in time.
    let waiting = thread::spawn({
        let root = folder.0.clone();
        move || {
            let wait = Duration::from_secs(10);
            Device::open(&root, DEVICE_LAYOUTS, SECOND, wait)
                .unwrap()
                .status
        }
    });
    thread::sleep(Duration::from_millis(100));
    drop(setup);
    assert_eq!(waiting.join().unwrap(), Status::Open);

    let recovery = hold(LIFETIME_LOCK);
    recovery.lock().unwrap();
    folder.refuses(Status::BeingRecovered, "during recovery");
    drop(recovery);

    let first = folder.open(SECOND).device.unwrap();
    let second = folder.open(SECOND).device.unwrap();
    let recovery = hold(LIFETIME_LOCK);
    assert!(recovery.try_lock().is_err(), "while two have it open");
    drop(first);
    assert!(recovery.try_lock().is_err(), "while one has it open");
    drop(second);
    recovery.try_lock().unwrap();
    // Refused and finished opens must not keep the setup lock.
    hold(SETUP_LOCK).try_lock().unwrap();
}

#[test]
fn an_invalid_id_creates_nothing() {
    let folder = Folder::new("invalid");
    assert!(Device::open(&folder.0, DEVICE_LAYOUTS, "me", NO_WAIT).is_err());
    assert!(!folder.0.exists());
}

#[test]
fn update_locks_belong_to_one_campaign_and_end_with_the_device() {
    let folder = Folder::used("update-locks");
    let mut device = folder.open(SECOND).device.unwrap();
    let mut other = folder.open(SECOND).device.unwrap();
    let token = device.lock_entry(FIRST).unwrap().unwrap();
    assert_eq!(device.lock_entry(FIRST).unwrap(), None, "in the same copy");
    assert_eq!(other.lock_entry(FIRST).unwrap(), None, "in another copy");
    assert!(other.lock_entry(SECOND).unwrap().is_some());
    device.unlock_entry(token).unwrap();
    assert!(device.read_entry(token).is_err(), "after unlocking");
    assert!(other.lock_entry(FIRST).unwrap().is_some());
    drop(other);
    assert!(device.lock_entry(FIRST).unwrap().is_some());
    assert!(device.lock_entry("../escape").is_err());
}

#[test]
fn device_notes_persist_update_and_reject_invalid_campaign_ids() {
    use super::super::contents::Note;
    let folder = Folder::new("notes");
    let device = folder.open(FIRST).device.unwrap();
    assert_eq!(device.notes().unwrap(), vec![]);
    assert!(
        device
            .save_note(&Note {
                campaign_id: "../bad".into(),
                member_id: None,
                last_opened: None,
            })
            .is_err()
    );
    device
        .save_note(&Note {
            campaign_id: SECOND.into(),
            member_id: Some(FIRST.into()),
            last_opened: Some("2026-12-29T10:00:00.000Z".into()),
        })
        .unwrap();
    device
        .save_note(&Note {
            campaign_id: FIRST.into(),
            member_id: None,
            last_opened: None,
        })
        .unwrap();
    device
        .save_note(&Note {
            campaign_id: FIRST.into(),
            member_id: Some(SECOND.into()),
            last_opened: Some("2026-12-29T11:00:00.000Z".into()),
        })
        .unwrap();
    drop(device);

    let reopened = folder.open(FIRST).device.unwrap();
    assert_eq!(
        reopened.notes().unwrap(),
        vec![
            Note {
                campaign_id: FIRST.into(),
                member_id: Some(SECOND.into()),
                last_opened: Some("2026-12-29T11:00:00.000Z".into()),
            },
            Note {
                campaign_id: SECOND.into(),
                member_id: Some(FIRST.into()),
                last_opened: Some("2026-12-29T10:00:00.000Z".into()),
            },
        ]
    );
    assert_eq!(DEVICE_LAYOUTS.len(), 1, "layout version stays locked at 1");
}

#[test]
fn archived_flags_persist_independently_per_member_and_restore() {
    use super::super::contents::Archived;
    let folder = Folder::new("archived");
    let device = folder.open(FIRST).device.unwrap();
    let t1 = "2026-12-29T10:00:00.000Z";
    let t2 = "2026-12-29T10:05:00.000Z";

    assert!(device.set_archived("../bad", "", true, t1).is_err());
    assert!(device.set_archived(FIRST, "", true, "").is_err());

    device.set_archived(FIRST, "", true, t1).unwrap();
    device.set_archived(SECOND, FIRST, true, t1).unwrap();
    device.set_archived(SECOND, SECOND, true, t2).unwrap();
    assert_eq!(device.archived().unwrap().len(), 3);

    device.set_archived(SECOND, FIRST, false, t2).unwrap();
    device.set_archived(FIRST, "", false, t2).unwrap();
    drop(device);

    let reopened = folder.open(FIRST).device.unwrap();
    assert_eq!(
        reopened.archived().unwrap(),
        vec![Archived {
            campaign_id: SECOND.into(),
            member_id: SECOND.into(),
            archived_at: t2.into(),
        }]
    );
    assert_eq!(DEVICE_LAYOUTS.len(), 1, "layout version stays locked at 1");
}
