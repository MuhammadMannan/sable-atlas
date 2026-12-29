//! Places where the storage tests can make a write fail or the app stop. Without the
//! `storage-test` feature these do nothing.

#[cfg(not(feature = "storage-test"))]
mod inactive {
    pub fn before_write() -> rusqlite::Result<()> {
        Ok(())
    }

    pub fn save_ended() {}

    pub fn reached(_point: &str) {}
}
#[cfg(not(feature = "storage-test"))]
pub use inactive::*;

#[cfg(feature = "storage-test")]
mod active {
    use std::sync::atomic::{AtomicU32, Ordering};

    static WRITES_LEFT: AtomicU32 = AtomicU32::new(0);

    /// Makes the nth write from now fail, counting from 1. Zero clears it.
    pub fn fail_before(write: u32) {
        WRITES_LEFT.store(write, Ordering::SeqCst);
    }

    pub fn before_write() -> rusqlite::Result<()> {
        let left = WRITES_LEFT.load(Ordering::SeqCst);
        if left > 0 {
            WRITES_LEFT.store(left - 1, Ordering::SeqCst);
        }
        if left == 1 {
            return Err(rusqlite::Error::InvalidQuery);
        }
        Ok(())
    }

    /// Forgets a failure that wasn't reached, so it can't hit a later save.
    pub fn save_ended() {
        fail_before(0);
    }

    /// If the test asked for this point, says so in the log and waits to be killed, or for a
    /// file called `go-on` in the test's folder.
    pub fn reached(point: &str) {
        if std::env::var("SABLE_TEST_STOP_AT").is_ok_and(|wanted| wanted == point) {
            let _ = crate::storage::testing::test_log(&format!("stopped at {point}"));
            let go_on = crate::storage::testing::folder().join("go-on");
            while !go_on.exists() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
    }
}
#[cfg(feature = "storage-test")]
pub use active::*;
