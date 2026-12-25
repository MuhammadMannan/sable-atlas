//! Campaign databases on desktop (docs/adr/0003 and 0011).
//!
//! The rules for changes are in `packages/core`. This module only loads, saves and cleans up.
//! The webview calls a fixed set of commands and can't send SQL or paths.

mod campaign;
pub mod commands;
mod faults;
mod files;
mod layout;
#[cfg(feature = "storage-test")]
pub mod testing;
