//! What the shared storage suite can't reach. That suite runs in the real app.

use super::*;
use crate::storage::layout::LAYOUTS;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("sable-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        Self(path)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn layouts(extra: &[&str]) -> Vec<String> {
    LAYOUTS
        .iter()
        .chain(extra)
        .map(ToString::to_string)
        .collect()
}

fn open(folder: &Folder, extra: &[&str]) -> (OpenStatus, Option<Campaign>) {
    Campaign::open(&folder.0, layouts(extra)).unwrap()
}

fn writes(position: i64, text: &str) -> Writes {
    Writes {
        position,
        records: vec![RecordRow {
            id: "town".into(),
            r#type: Some("entry".into()),
            json: text.into(),
        }],
        changes: vec![ChangeRow {
            id: format!("change-{}", position + 1),
            record_ids: vec!["town".into()],
            checked_ids: vec![],
            json: text.into(),
        }],
        commands: vec![],
        erasure: None,
    }
}

fn with_content(name: &str) -> Folder {
    let folder = Folder::new(name);
    let mut campaign = open(&folder, &[]).1.unwrap();
    assert_eq!(
        campaign.save(&writes(0, "original")).unwrap(),
        SaveStatus::Saved
    );
    folder
}

fn text(campaign: &Campaign) -> Vec<String> {
    campaign.records(&["town".into()]).unwrap()
}

#[test]
fn every_required_setting_is_on() {
    let folder = Folder::new("settings");
    let campaign = open(&folder, &[]).1.unwrap();
    let setting = |name: &str| -> i64 {
        let sql = format!("PRAGMA {name}");
        campaign
            .connection
            .query_row(&sql, [], |row| row.get(0))
            .unwrap()
    };
    assert_eq!(setting("secure_delete"), 1);
    assert_eq!(setting("synchronous"), 2, "FULL");
    assert_eq!(setting("temp_store"), 2, "MEMORY");
    assert_eq!(setting("fullfsync"), 1);
    assert_eq!(setting("checkpoint_fullfsync"), 1);
}

#[test]
fn a_save_based_on_older_data_is_refused() {
    let folder = with_content("moved");
    let mut campaign = open(&folder, &[]).1.unwrap();
    assert_eq!(
        campaign.save(&writes(0, "late")).unwrap(),
        SaveStatus::Moved
    );
    assert_eq!(text(&campaign), ["original"]);
    assert_eq!(
        campaign.save(&writes(1, "next")).unwrap(),
        SaveStatus::Saved
    );
}

#[test]
fn a_second_copy_of_the_app_is_kept_out() {
    let folder = with_content("lock");
    let first = open(&folder, &[]).1.unwrap();
    assert_eq!(open(&folder, &[]).0, OpenStatus::InUse);
    drop(first);
    assert_eq!(open(&folder, &[]).0, OpenStatus::Open);
}

#[test]
fn a_damaged_database_is_reported_and_kept() {
    let folder = with_content("damaged");
    let path = folder.0.join(DATABASE);
    let original = fs::read(&path).unwrap();
    let mut middle = original.clone();
    middle[4096..].fill(0xAB);
    for damaged in [vec![0xAB; 8192], middle] {
        fs::write(&path, &damaged).unwrap();
        assert_eq!(open(&folder, &[]).0, OpenStatus::Corrupt);
        assert!(
            fs::read(&path).unwrap() == damaged,
            "the damaged file changed"
        );
    }
}

#[test]
fn a_newer_database_is_refused_unchanged() {
    let folder = with_content("newer");
    let extra = ["CREATE TABLE notes (id TEXT) STRICT;"];
    let campaign = open(&folder, &extra).1.unwrap();
    campaign.finish_migration(true).unwrap();
    let before = fs::read(folder.0.join(DATABASE)).unwrap();
    assert_eq!(open(&folder, &[]).0, OpenStatus::NewerVersion);
    assert!(fs::read(folder.0.join(DATABASE)).unwrap() == before);
}

#[test]
fn a_migration_backs_up_first_and_switches_only_when_accepted() {
    let folder = with_content("migrate");
    let before = fs::read(folder.0.join(DATABASE)).unwrap();
    let extra = ["UPDATE records SET json = 'migrated';"];

    let (status, campaign) = open(&folder, &extra);
    assert_eq!(status, OpenStatus::Migrated);
    let mut campaign = campaign.unwrap();
    assert_eq!(text(&campaign), ["migrated"]);
    assert!(campaign.save(&writes(1, "too early")).is_err());
    let backup = folder.0.join(BACKUPS).join("before-layout-2.db");
    assert!(backup.exists());

    let (status, _) = campaign.finish_migration(false).unwrap();
    assert_eq!(status, OpenStatus::MigrationFailed);
    assert!(!folder.0.join(MIGRATION_COPY).exists());
    assert!(fs::read(folder.0.join(DATABASE)).unwrap() == before);

    let campaign = open(&folder, &extra).1.unwrap();
    let (status, campaign) = campaign.finish_migration(true).unwrap();
    assert_eq!(status, OpenStatus::Open);
    assert_eq!(text(&campaign.unwrap()), ["migrated"]);
    let backup = Connection::open(backup).unwrap();
    let kept: String = backup
        .query_row("SELECT json FROM records", [], |row| row.get(0))
        .unwrap();
    assert_eq!(kept, "original");
}

#[test]
fn a_failed_migration_step_leaves_the_original() {
    let folder = with_content("failed");
    let before = fs::read(folder.0.join(DATABASE)).unwrap();
    let extra = ["DELETE FROM records;", "THIS IS NOT SQL;"];
    assert_eq!(open(&folder, &extra).0, OpenStatus::MigrationFailed);
    assert!(fs::read(folder.0.join(DATABASE)).unwrap() == before);
    assert_eq!(text(&open(&folder, &[]).1.unwrap()), ["original"]);
}

#[test]
fn no_migration_starts_without_a_backup() {
    let folder = with_content("no-backup");
    let before = fs::read(folder.0.join(DATABASE)).unwrap();
    // A file where the backup folder should be.
    fs::write(folder.0.join(BACKUPS), "").unwrap();
    assert!(Campaign::open(&folder.0, layouts(&["DELETE FROM records;"])).is_err());
    assert!(!folder.0.join(MIGRATION_COPY).exists());
    assert!(fs::read(folder.0.join(DATABASE)).unwrap() == before);
}
