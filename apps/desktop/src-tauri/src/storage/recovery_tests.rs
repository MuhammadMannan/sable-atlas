//! What needs prepared or damaged files. The rest runs in the real app.

use std::fs::OpenOptions;

use super::*;
use crate::storage::device::tests::{FIRST, Folder, NO_WAIT, SECOND};
use crate::storage::layout::DEVICE_LAYOUTS;

const THIRD: &str = "2c9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f62";
const PAGE: usize = 4096;

/// Spread over all first digits, like random IDs.
fn campaign(number: usize) -> String {
    let start = (number * 0x00a3_d70a) & 0xffff_ffff;
    format!("{start:08x}-0000-4000-8000-{number:012}")
}

/// A device with a listed campaign, a note and an archived campaign for each number.
fn filled(name: &str, campaigns: usize) -> Folder {
    let folder = Folder::used(name);
    let mut database = Connection::open(folder.database()).unwrap();
    let transaction = database.transaction().unwrap();
    for number in 0..campaigns {
        let id = campaign(number);
        let name = format!("Campaign {number}");
        for (query, value) in [
            (
                "INSERT INTO catalog VALUES (?1, 'ready', ?2, NULL, '{}')",
                name.as_str(),
            ),
            ("INSERT INTO notes VALUES (?1, ?2, NULL)", "dm"),
            ("INSERT INTO archived VALUES (?1, '', ?2)", "2026-12-26"),
        ] {
            transaction.execute(query, [&id, value]).unwrap();
        }
    }
    transaction.commit().unwrap();
    database.close().unwrap();
    folder
}

fn lose_the_id(folder: &Folder) {
    let database = Connection::open(folder.database()).unwrap();
    database.execute("DELETE FROM installation", []).unwrap();
}

fn begin(folder: &Folder) -> Begun {
    Recovery::begin(&folder.0, DEVICE_LAYOUTS, NO_WAIT).unwrap()
}

fn ready(folder: &Folder) -> (Recovery, Salvaged) {
    let begun = begin(folder);
    assert_eq!(begun.status, Status::Ready);
    begun.found.unwrap()
}

/// What `packages/core` does, except that it also checks the rows and looks at the campaigns.
fn contents(salvaged: &Salvaged) -> Contents {
    Contents {
        catalog: salvaged.catalog.rows.clone(),
        notes: salvaged.notes.rows.clone(),
        archived: salvaged.archived.rows.clone(),
    }
}

/// The files of the damaged copy, without the empty log that reading can leave.
fn damaged_files(folder: &Folder) -> Vec<(PathBuf, Vec<u8>)> {
    let mut files = folder.files();
    files.retain(|(path, bytes)| path.starts_with(folder.copy(1)) && !is_empty_log(path, bytes));
    files
}

fn is_empty_log(path: &Path, bytes: &[u8]) -> bool {
    bytes.is_empty() && path.to_string_lossy().ends_with("-wal")
}

#[test]
fn a_recovered_database_has_every_row_and_a_new_id() {
    let folder = filled("recover", 3);
    lose_the_id(&folder);
    let before = damaged_files(&folder);
    assert!(folder.open(SECOND).device.is_none());

    let (recovery, salvaged) = ready(&folder);
    assert_eq!(salvaged.installation_id, None);
    assert!(!salvaged.may_miss_recent_changes);
    for (kept, complete) in [
        (salvaged.catalog.rows.len(), salvaged.catalog.complete),
        (salvaged.notes.rows.len(), salvaged.notes.complete),
        (salvaged.archived.rows.len(), salvaged.archived.complete),
    ] {
        assert_eq!((kept, complete), (3, true));
    }
    // The damaged one stays the current one until the very end.
    assert!(!folder.copy(2).join("complete").exists());
    let saved = contents(&salvaged);
    recovery.finish(DEVICE_LAYOUTS, SECOND, &saved).unwrap();

    assert!(
        damaged_files(&folder) == before,
        "the damaged files changed"
    );
    assert!(!folder.copy(2).join(DAMAGED_COPY).exists());
    let mut opened = folder.open(THIRD);
    let device = opened.device.as_mut().unwrap();
    assert!(!opened.created);
    assert_eq!(device.installation_id, SECOND);
    assert_eq!(device.take_number().unwrap(), 1);
    assert!(saved.is_saved_in(&device.connection));
}

#[test]
fn every_kind_of_damage_can_be_recovered_and_leaves_the_files_alone() {
    type Damage = (&'static str, usize, fn(&Path));
    let damage: [Damage; 6] = [
        ("garbage", 0, |path| {
            fs::write(path, "not a database".repeat(1000)).unwrap();
        }),
        ("an empty file", 0, |path| fs::write(path, "").unwrap()),
        ("a missing file", 0, |path| fs::remove_file(path).unwrap()),
        ("a damaged header", 0, |path| {
            let mut bytes = fs::read(path).unwrap();
            bytes[..100].fill(0xff);
            fs::write(path, bytes).unwrap();
        }),
        ("a lost table", 2, |path| {
            let database = Connection::open(path).unwrap();
            database.execute("DROP TABLE archived", []).unwrap();
        }),
        ("a lost row", 2, |path| {
            let database = Connection::open(path).unwrap();
            database.execute("DELETE FROM installation", []).unwrap();
        }),
    ];
    for (what, notes, action) in damage {
        let folder = filled(&format!("recover-{}", what.replace(' ', "-")), 2);
        action(&folder.database());
        let before = damaged_files(&folder);
        let (recovery, salvaged) = ready(&folder);
        assert_eq!(salvaged.notes.rows.len(), notes, "{what}");
        assert_eq!(salvaged.notes.complete, notes > 0, "{what}");
        assert_eq!(salvaged.archived.complete, what == "a lost row", "{what}");
        let saved = contents(&salvaged);
        recovery.finish(DEVICE_LAYOUTS, SECOND, &saved).unwrap();
        assert!(damaged_files(&folder) == before, "{what} changed a file");
        let device = folder.open(THIRD).device.unwrap();
        assert_eq!(device.installation_id, SECOND, "{what}");
        assert!(saved.is_saved_in(&device.connection), "{what}");
    }
}

/// The pages that hold the rows of a table, not the ones that only point to them.
fn leaf_pages(path: &Path, table: &str) -> Vec<usize> {
    let database = Connection::open(path).unwrap();
    let root: u32 = database
        .query_row(
            "SELECT rootpage FROM sqlite_schema WHERE name = ?1",
            [table],
            |row| row.get(0),
        )
        .unwrap();
    drop(database);
    let bytes = fs::read(path).unwrap();
    let start = (root as usize - 1) * PAGE;
    assert_eq!(bytes[start], 2, "{table} needs more than one page");
    let number = |at: usize| u16::from_be_bytes([bytes[at], bytes[at + 1]]) as usize;
    (0..number(start + 3))
        .map(|cell| {
            let at = start + number(start + 12 + 2 * cell);
            u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap()) as usize
        })
        .collect()
}

#[test]
fn reads_around_damaged_pages_and_says_that_rows_are_missing() {
    let total = 1000;
    let folder = filled("recover-pages", total);
    let path = folder.database();
    let leaves = leaf_pages(&path, "notes");
    assert!(leaves.len() > 4, "{} pages", leaves.len());
    let mut bytes = fs::read(&path).unwrap();
    // Rows between two damaged pages can't be reached from either end.
    let mut on_pages = 0;
    for page in [leaves[1], leaves[3]] {
        let count = (page - 1) * PAGE + 3;
        on_pages += usize::from(u16::from_be_bytes([bytes[count], bytes[count + 1]]));
        bytes[(page - 1) * PAGE..page * PAGE].fill(0xff);
    }
    fs::write(&path, bytes).unwrap();

    let (recovery, salvaged) = ready(&folder);
    assert_eq!(salvaged.installation_id.as_deref(), Some(FIRST));
    assert_eq!(salvaged.catalog.rows.len(), total);
    assert!(salvaged.catalog.complete);
    assert!(!salvaged.notes.complete);
    let mut kept: Vec<_> = salvaged
        .notes
        .rows
        .iter()
        .map(|note| serde_json::to_value(note).unwrap()["campaignId"].to_string())
        .collect();
    kept.sort();
    let unique = kept.len();
    kept.dedup();
    assert_eq!(kept.len(), unique, "a row was read twice");
    // Only the rows on those two pages are lost, and nothing from between them.
    assert_eq!(total - unique, on_pages);
    let saved = contents(&salvaged);
    recovery.finish(DEVICE_LAYOUTS, SECOND, &saved).unwrap();
    assert!(saved.is_saved_in(&folder.open(THIRD).device.unwrap().connection));
}

#[test]
fn a_value_that_is_not_text_is_counted() {
    let folder = filled("recover-values", 2);
    lose_the_id(&folder);
    let database = Connection::open(folder.database()).unwrap();
    database
        .execute(
            "UPDATE notes SET member_id = CAST(x'ff' AS TEXT) WHERE campaign_id = ?1",
            [campaign(0)],
        )
        .unwrap();
    drop(database);
    let (_recovery, salvaged) = ready(&folder);
    let notes = salvaged.notes;
    assert_eq!((notes.rows.len(), notes.unreadable), (1, 1));
    assert!(notes.complete);
}

#[test]
fn changes_that_are_only_in_the_log_are_recovered() {
    let folder = filled("recover-log", 1);
    lose_the_id(&folder);
    let path = folder.database();
    let source = folder.0.join("source.db");
    fs::copy(&path, &source).unwrap();
    let writer = Connection::open(&source).unwrap();
    writer
        .execute("UPDATE notes SET member_id = 'in the log'", [])
        .unwrap();
    // Copied while it is open, so the change isn't in the database file yet.
    let log = files::companion(&path, "-wal");
    fs::copy(files::companion(&source, "-wal"), &log).unwrap();
    drop(writer);
    let before = damaged_files(&folder);
    assert!(
        before
            .iter()
            .any(|(path, bytes)| *path == log && !bytes.is_empty())
    );

    let (recovery, salvaged) = ready(&folder);
    let note = serde_json::to_value(&salvaged.notes.rows[0]).unwrap();
    assert_eq!(note["memberId"], "in the log");
    assert!(salvaged.may_miss_recent_changes);
    recovery
        .finish(DEVICE_LAYOUTS, SECOND, &contents(&salvaged))
        .unwrap();
    assert!(damaged_files(&folder) == before);
}

#[test]
fn only_a_damaged_current_database_is_recovered() {
    let refuses = |folder: &Folder, status, what: &str| {
        fs::create_dir_all(&folder.0).unwrap();
        let copies = || find_copies(&folder.0).unwrap();
        let before = copies();
        let begun = begin(folder);
        assert_eq!(begun.status, status, "{what}");
        assert!(begun.found.is_none(), "{what}");
        assert_eq!(copies(), before, "{what}");
        // Nothing keeps the locks.
        for name in [SETUP_LOCK, LIFETIME_LOCK] {
            let file = File::create(folder.0.join(name)).unwrap();
            file.try_lock().unwrap();
        }
    };
    refuses(&Folder::new("recover-none"), Status::NotDamaged, "nothing");
    let folder = Folder::used("recover-fine");
    refuses(&folder, Status::NotDamaged, "a good one");
    let database = Connection::open(folder.database()).unwrap();
    database.pragma_update(None, "user_version", 2).unwrap();
    drop(database);
    refuses(&folder, Status::NewerVersion, "a newer layout");

    let folder = Folder::used("recover-older");
    let layouts = [DEVICE_LAYOUTS[0], "CREATE TABLE extra (id TEXT) STRICT;"];
    let begun = Recovery::begin(&folder.0, &layouts, NO_WAIT).unwrap();
    assert_eq!(begun.status, Status::NeedsMigration);
}

#[test]
fn recovery_and_use_keep_each_other_out() {
    let folder = Folder::used("recover-locks");
    let open = folder.open(SECOND).device.unwrap();
    lose_the_id(&folder);
    assert_eq!(begin(&folder).status, Status::InUse);
    assert_eq!(find_copies(&folder.0).unwrap(), (Some(1), 1));
    drop(open);

    let (recovery, _) = ready(&folder);
    assert_eq!(begin(&folder).status, Status::Busy);
    assert_eq!(folder.open(SECOND).status, device::Status::Busy);
    drop(recovery);
    assert_eq!(folder.open(SECOND).status, device::Status::Damaged);
}

#[test]
fn a_failed_or_stopped_recovery_can_be_repeated() {
    let folder = filled("recover-again", 2);
    lose_the_id(&folder);
    let before = damaged_files(&folder);

    drop(ready(&folder));
    let (recovery, salvaged) = ready(&folder);
    // Rows that the new database refuses.
    let mut wrong = contents(&salvaged);
    wrong.notes.extend(wrong.notes.clone());
    assert!(recovery.finish(DEVICE_LAYOUTS, SECOND, &wrong).is_err());
    let (recovery, salvaged) = ready(&folder);
    let right = contents(&salvaged);
    assert!(recovery.finish(DEVICE_LAYOUTS, "me", &right).is_err());

    // None of the three attempts counts.
    assert_eq!(find_copies(&folder.0).unwrap(), (Some(1), 4));
    assert_eq!(folder.open(THIRD).status, device::Status::Damaged);
    assert!(damaged_files(&folder) == before);

    let (recovery, salvaged) = ready(&folder);
    let saved = contents(&salvaged);
    recovery.finish(DEVICE_LAYOUTS, SECOND, &saved).unwrap();
    assert_eq!(find_copies(&folder.0).unwrap(), (Some(5), 5));
    // The recovered one can be damaged too. Then the first one still isn't used.
    fs::write(folder.copy(5).join(DATABASE), "damaged").unwrap();
    assert_eq!(folder.open(THIRD).status, device::Status::Damaged);
    let (recovery, salvaged) = ready(&folder);
    assert!(salvaged.notes.rows.is_empty() && !salvaged.notes.complete);
    recovery
        .finish(DEVICE_LAYOUTS, THIRD, &Contents::default())
        .unwrap();
    assert_eq!(folder.open(FIRST).device.unwrap().installation_id, THIRD);
    assert!(damaged_files(&folder) == before);
}

#[test]
fn nothing_is_promoted_if_the_damaged_files_change_meanwhile() {
    let folder = filled("recover-changed", 1);
    lose_the_id(&folder);
    let (recovery, salvaged) = ready(&folder);
    let mut file = OpenOptions::new()
        .append(true)
        .open(folder.database())
        .unwrap();
    std::io::Write::write_all(&mut file, b"x").unwrap();
    drop(file);
    let finished = recovery.finish(DEVICE_LAYOUTS, SECOND, &contents(&salvaged));
    assert!(finished.is_err());
    assert_eq!(find_copies(&folder.0).unwrap().0, Some(1));
}

#[test]
fn nothing_is_promoted_if_a_row_was_not_saved() {
    let folder = filled("recover-lost", 1);
    lose_the_id(&folder);
    for table in ["catalog", "notes", "archived"] {
        // SQLite accepts every write, but the row is gone afterwards.
        let layout = format!(
            "{} CREATE TRIGGER lose AFTER INSERT ON {table} BEGIN DELETE FROM {table}; END;",
            DEVICE_LAYOUTS[0]
        );
        let (recovery, salvaged) = ready(&folder);
        let finished = recovery.finish(&[&layout], SECOND, &contents(&salvaged));
        assert!(finished.is_err(), "{table}");
        assert_eq!(find_copies(&folder.0).unwrap().0, Some(1), "{table}");
    }
}

#[test]
fn a_database_that_differs_from_what_was_wanted_is_noticed() {
    let folder = filled("recover-compare", 2);
    let (whole, connection) = {
        let connection = Connection::open(folder.database()).unwrap();
        let rows = Contents {
            catalog: salvage_catalog(&connection).rows,
            notes: salvage_notes(&connection).rows,
            archived: salvage_archived(&connection).rows,
        };
        (rows, connection)
    };
    assert!(whole.is_saved_in(&connection));
    let mut reversed = whole.clone();
    reversed.notes.reverse();
    assert!(reversed.is_saved_in(&connection));
    for table in ["catalog", "notes", "archived"] {
        connection.execute_batch("BEGIN").unwrap();
        connection
            .execute(
                &format!("DELETE FROM {table} WHERE campaign_id = ?1"),
                [campaign(1)],
            )
            .unwrap();
        assert!(!whole.is_saved_in(&connection), "{table}");
        connection.execute_batch("ROLLBACK").unwrap();
    }
}
