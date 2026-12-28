//! What needs prepared or damaged files. The rest runs in the real app.

use std::path::PathBuf;

use super::*;
use crate::storage::campaign::{Campaign, Mode, OpenStatus};
use crate::storage::layout::LAYOUTS;

const ID: &str = "0b9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f60";

struct Campaigns(PathBuf);

impl Campaigns {
    fn new(name: &str) -> Self {
        let name = format!("sable-inspect-{}-{name}", std::process::id());
        let path = std::env::temp_dir().join(name);
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn folder(&self) -> PathBuf {
        self.0.join(ID)
    }

    fn open(&self) -> (OpenStatus, Option<Campaign>) {
        let layouts = LAYOUTS.iter().map(ToString::to_string).collect();
        let mode = match self.folder().join(DATABASE).exists() {
            true => Mode::Existing,
            false => Mode::Create,
        };
        Campaign::open(&self.folder(), layouts, mode).unwrap()
    }

    /// A closed campaign with one record.
    fn saved(name: &str) -> Self {
        let campaigns = Self::new(name);
        drop(campaigns.open());
        campaigns.write("INSERT INTO records VALUES ('a', 'campaign', '{\"n\":1}')");
        campaigns
    }

    fn write(&self, sql: &str) {
        let connection = Connection::open(self.folder().join(DATABASE)).unwrap();
        connection.execute_batch(sql).unwrap();
    }

    fn inspect(&self) -> Inspection {
        inspect(&self.folder(), ID, LAYOUTS.len()).unwrap()
    }

    /// Every file and its content, except the index of the log, which SQLite rebuilds.
    fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
        let Ok(entries) = fs::read_dir(self.folder()) else {
            return Vec::new();
        };
        let mut files: Vec<_> = entries
            .map(|entry| entry.unwrap().path())
            .filter(|path| !path.to_string_lossy().ends_with("-shm"))
            .map(|path| (path.clone(), fs::read(path).unwrap()))
            .collect();
        files.sort();
        files
    }

    /// Looking twice must give this result and leave every file as it was.
    fn finds(&self, expected: &Inspection) {
        let before = self.files();
        for _ in 0..2 {
            assert_eq!(&self.inspect(), expected);
        }
        let mut after = self.files();
        // Reading a database can leave an empty log beside it.
        after.retain(|(path, bytes)| {
            !bytes.is_empty() || before.iter().any(|(known, _)| known == path)
        });
        assert!(before == after, "{expected:?} changed a file");
    }
}

impl Drop for Campaigns {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read_with(json: &str) -> Inspection {
    Inspection::Read {
        records: vec![json.into()],
        is_empty: false,
    }
}

#[test]
fn a_saved_campaign_is_read_unchanged() {
    Campaigns::saved("read").finds(&read_with(r#"{"n":1}"#));
}

#[test]
fn changes_still_in_the_log_are_read_and_stay_there() {
    let original = Campaigns::saved("log");
    let connection = Connection::open(original.folder().join(DATABASE)).unwrap();
    connection
        .execute_batch("PRAGMA wal_autocheckpoint = 0; UPDATE records SET json = '{\"n\":2}'")
        .unwrap();
    // What a crash leaves: the database, and a log that was never moved into it.
    let crashed = Campaigns::new("log-crashed");
    fs::create_dir(crashed.folder()).unwrap();
    for name in ["campaign.db", "campaign.db-wal", LOCK] {
        fs::copy(original.folder().join(name), crashed.folder().join(name)).unwrap();
    }
    let log = crashed.folder().join("campaign.db-wal");
    assert!(fs::metadata(&log).unwrap().len() > 0);
    crashed.finds(&read_with(r#"{"n":2}"#));
}

#[test]
fn nothing_is_created_for_a_missing_campaign() {
    let campaigns = Campaigns::new("missing");
    campaigns.finds(&Inspection::Missing);
    assert!(!campaigns.folder().exists());
    fs::create_dir(campaigns.folder()).unwrap();
    campaigns.finds(&Inspection::Missing);
    assert!(campaigns.files().is_empty());
}

#[test]
fn unfinished_databases_are_empty() {
    let campaigns = Campaigns::new("empty");
    fs::create_dir(campaigns.folder()).unwrap();
    File::create(campaigns.folder().join(DATABASE)).unwrap();
    campaigns.finds(&Inspection::Empty);
    campaigns.write("PRAGMA journal_mode = WAL");
    campaigns.finds(&Inspection::Empty);
}

#[test]
fn other_layouts_are_neither_migrated_nor_read() {
    let campaigns = Campaigns::saved("layouts");
    campaigns.write("PRAGMA user_version = 99");
    campaigns.finds(&Inspection::NewerVersion);
    campaigns.write("PRAGMA user_version = 1");
    let newer_app = inspect(&campaigns.folder(), ID, 2).unwrap();
    assert_eq!(newer_app, Inspection::OlderVersion);
}

#[test]
fn damage_is_reported_and_left_alone() {
    let campaigns = Campaigns::saved("damage");
    let path = campaigns.folder().join(DATABASE);
    let whole = fs::read(&path).unwrap();
    let mut header = whole.clone();
    header[..16].fill(b'x');
    fs::write(&path, header).unwrap();
    campaigns.finds(&Inspection::Damaged);
    let mut pages = whole.clone();
    pages[4096..].fill(0xff);
    fs::write(&path, pages).unwrap();
    campaigns.finds(&Inspection::Damaged);
    fs::write(&path, whole).unwrap();
    campaigns.write("DROP TABLE records");
    campaigns.finds(&Inspection::Damaged);
}

#[test]
fn an_open_campaign_is_in_use_and_can_be_opened_again_after_a_look() {
    let campaigns = Campaigns::saved("in-use");
    let (_, open) = campaigns.open();
    assert_eq!(campaigns.inspect(), Inspection::InUse);
    drop(open);
    campaigns.finds(&read_with(r#"{"n":1}"#));
    assert_eq!(campaigns.open().0, OpenStatus::Open);
}

#[test]
fn finds_campaigns_and_copies_but_nothing_else() {
    let campaigns = Campaigns::saved("find");
    let root = &campaigns.0;
    let copy = root.join(format!("{ID} copy"));
    fs::create_dir(&copy).unwrap();
    fs::copy(campaigns.folder().join(DATABASE), copy.join(DATABASE)).unwrap();
    // A folder without a database, and a file with a campaign's name.
    fs::create_dir(root.join(ID.replace('0', "1"))).unwrap();
    File::create(root.join(ID.replace('0', "2"))).unwrap();
    let found = find(root).unwrap();
    assert_eq!(found.campaign_ids, [ID]);
    assert_eq!(found.other_folders, [format!("{ID} copy")]);
}

#[test]
fn only_a_folder_that_was_never_made_has_no_campaigns() {
    let campaigns = Campaigns::new("root");
    let found = find(&campaigns.0.join("never-made")).unwrap();
    assert!(found.campaign_ids.is_empty() && found.other_folders.is_empty());
    let file = campaigns.0.join("file");
    File::create(&file).unwrap();
    assert!(find(&file).is_err(), "an unreadable folder looks empty");
}
