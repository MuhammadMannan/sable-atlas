//! Small file operations that must reach the disk or report that they didn't.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Result};
use std::path::{Path, PathBuf};

/// The database file and the files SQLite may keep beside it.
pub fn with_companions(database: &Path) -> [PathBuf; 4] {
    ["", "-wal", "-shm", "-journal"].map(|suffix| companion(database, suffix))
}

pub fn companion(database: &Path, suffix: &str) -> PathBuf {
    let mut name = database.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

/// Deletes a file. It's fine if there is none.
pub fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub fn is_missing_or_empty(path: &Path) -> Result<bool> {
    match fs::metadata(path) {
        Ok(info) => Ok(info.len() == 0),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error),
    }
}

pub fn sync(path: &Path) -> Result<()> {
    // Windows needs write access for this.
    OpenOptions::new().write(true).open(path)?.sync_all()
}

/// Replaces `to` with `from` in one step, so a crash leaves one or the other.
///
/// Never deletes `to` before renaming. On Windows, `std::fs::rename` calls
/// `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING`, and clearing the read-only bit
/// before a single retry avoids failing on read-only targets without creating a gap.
pub fn replace(from: &Path, to: &Path) -> Result<()> {
    match fs::rename(from, to) {
        Ok(()) => {}
        #[cfg(windows)]
        Err(error) if error.kind() == ErrorKind::PermissionDenied && to.exists() => {
            let mut perms = fs::metadata(to)?.permissions();
            if perms.readonly() {
                // Windows-only: clears the Windows read-only attribute (not Unix mode
                // bits) so the existing destination can be replaced in place.
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                fs::set_permissions(to, perms)?;
            }
            fs::rename(from, to)?;
        }
        Err(error) => return Err(error),
    }
    to.parent().map_or(Ok(()), sync_folder)
}

/// Makes new names in a folder last through a power cut. Windows has no such call.
pub fn sync_folder(folder: &Path) -> Result<()> {
    if cfg!(unix) {
        File::open(folder)?.sync_all()?;
    }
    Ok(())
}
