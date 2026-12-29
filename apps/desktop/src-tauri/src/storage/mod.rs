//! Campaign databases (docs/adr/0003 and 0011) and the device database (docs/adr/0014) on
//! desktop.
//!
//! The rules for changes are in `packages/core`. This module only loads, saves and cleans up.
//! The webview calls a fixed set of commands and can't send SQL or paths.

mod assets;
mod campaign;
mod catalog;
pub mod commands;
mod contents;
mod device;
mod faults;
mod files;
mod inspect;
mod layout;
mod recovery;
#[cfg(feature = "storage-test")]
pub mod testing;
