//! Campaign-scoped binary asset storage on disk (docs/adr/0003).
//!
//! Stores files under `<campaigns-root>/<campaign_id>/assets/`:
//! - `<sha256>.bin`: raw asset bytes (written and fsynced first)
//! - `<sha256>.meta`: 3-line metadata (`<byte_length>\n<mime_type>\n<created_at>`)
//!
//! Safety & concurrency invariants:
//! - Temporary files use `<name>.<pid>.<atomic_seq>.<suffix>.tmp` opened with
//!   `create_new(true)` so concurrent writers can never truncate or delete each other's temp.
//! - All operations on the same `campaign_id` acquire a per-campaign mutex so concurrent
//!   `put`/`get`/`has`/`stat`/`list`/`delete` calls cannot race across `.bin` and `.meta`.
//!   Different campaigns proceed in parallel.
//! - Rust independently verifies SHA-256 checksums, allowed MIME types, size limits,
//!   campaign existence (`campaign.db`), and rejects symlinks via `symlink_metadata`.
//! - Writing `.bin` before `.meta` and deleting `.meta` before `.bin` ensures crashes never
//!   leave metadata pointing to missing bytes.
//! - Re-uploading valid bytes checks the existing pair's integrity first and repairs corrupt
//!   or incomplete pairs instead of silently claiming deduplication.
//! - SQLite campaign and device schemas remain untouched at layout version 1.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use serde::Serialize;

use super::campaign::{DATABASE, Result};
use super::commands::is_uuid;
use super::files;

pub const MAX_ASSET_BYTES: usize = 25 * 1024 * 1024;
const ASSETS_DIR: &str = "assets";

/// Mirrors `ALLOWED_ASSET_MIMES` in `packages/core/src/domain/assets.ts`.
const ALLOWED_MIME_TYPES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "model/gltf-binary",
    "model/gltf+json",
    "application/json",
    "application/pdf",
    "text/plain",
    "text/markdown",
];

static NEXT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static CAMPAIGN_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();

fn campaign_lock(campaign_id: &str) -> Arc<Mutex<()>> {
    let registry = CAMPAIGN_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = registry.lock().unwrap_or_else(PoisonError::into_inner);
    map.entry(campaign_id.to_owned())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn lock_campaign<'a>(lock: &'a Mutex<()>) -> MutexGuard<'a, ()> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AssetMetadata {
    pub id: String,
    pub byte_length: u64,
    pub mime_type: String,
    pub created_at: String,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum PutAssetResult {
    Saved { deduplicated: bool },
    Invalid { reason: String },
    StorageFull,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ReadAssetResult {
    Found {
        id: String,
        bytes: Vec<u8>,
        byte_length: u64,
        mime_type: String,
        created_at: String,
    },
    Missing,
    Corrupt {
        reason: String,
    },
    Invalid {
        reason: String,
    },
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum StatAssetResult {
    Found { metadata: AssetMetadata },
    Missing,
    Corrupt { reason: String },
    Invalid { reason: String },
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum DeleteAssetResult {
    Deleted,
    Missing,
    Invalid { reason: String },
}

/// Exact lowercase 64-character SHA-256 hex digest. Prevents path traversal.
pub(super) fn is_sha256_hex(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Pure-Rust FIPS 180-4 SHA-256 hex digest (zero external crates, `#![forbid(unsafe_code)]`).
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9 + 63) & !63);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, slot) in w.iter_mut().take(16).enumerate() {
            let base = i * 4;
            *slot = u32::from_be_bytes([
                chunk[base],
                chunk[base + 1],
                chunk[base + 2],
                chunk[base + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(out, "{word:08x}");
    }
    out
}

fn ensure_not_symlink(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err("Symlinks are not permitted in campaign asset storage.".into())
        }
        Ok(_) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

fn campaign_folder(campaigns_root: &Path, campaign_id: &str) -> Result<PathBuf> {
    if !is_uuid(campaign_id) {
        return Err("The campaign ID isn't valid.".into());
    }
    let folder = campaigns_root.join(campaign_id);
    ensure_not_symlink(&folder)?;
    Ok(folder)
}

fn assets_dir(campaigns_root: &Path, campaign_id: &str) -> Result<PathBuf> {
    let dir = campaign_folder(campaigns_root, campaign_id)?.join(ASSETS_DIR);
    ensure_not_symlink(&dir)?;
    Ok(dir)
}

fn ensure_campaign_exists(campaigns_root: &Path, campaign_id: &str) -> Result<()> {
    let folder = campaign_folder(campaigns_root, campaign_id)?;
    let db_path = folder.join(DATABASE);
    let meta = match fs::symlink_metadata(&db_path) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Err("The campaign does not exist.".into());
        }
        Err(err) => return Err(err.into()),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("The campaign database path is invalid.".into());
    }
    Ok(())
}

fn bin_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.bin"))
}

fn meta_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.meta"))
}

fn is_single_line(value: &str) -> bool {
    !value.is_empty() && !value.contains('\n') && !value.contains('\r')
}

fn is_allowed_mime(mime_type: &str) -> bool {
    ALLOWED_MIME_TYPES.contains(&mime_type)
}

fn format_meta(byte_length: u64, mime_type: &str, created_at: &str) -> String {
    format!("{byte_length}\n{mime_type}\n{created_at}\n")
}

fn parse_meta(id: &str, raw: &str) -> std::result::Result<AssetMetadata, String> {
    let mut lines = raw.lines();
    let len_str = lines
        .next()
        .ok_or_else(|| format!("Asset metadata for \"{id}\" is empty."))?;
    let mime_type = lines
        .next()
        .ok_or_else(|| format!("Asset metadata for \"{id}\" is missing MIME type."))?;
    let created_at = lines
        .next()
        .ok_or_else(|| format!("Asset metadata for \"{id}\" is missing createdAt."))?;
    if lines.next().is_some() {
        return Err(format!(
            "Asset metadata for \"{id}\" contains unexpected lines."
        ));
    }
    let byte_length = len_str
        .parse::<u64>()
        .map_err(|_| format!("Asset metadata for \"{id}\" has invalid byte length."))?;
    if byte_length == 0 || byte_length as usize > MAX_ASSET_BYTES {
        return Err(format!(
            "Asset metadata for \"{id}\" byte length is out of range."
        ));
    }
    if !is_single_line(mime_type) || !is_single_line(created_at) {
        return Err(format!(
            "Asset metadata for \"{id}\" contains invalid fields."
        ));
    }
    Ok(AssetMetadata {
        id: id.to_owned(),
        byte_length,
        mime_type: mime_type.to_owned(),
        created_at: created_at.to_owned(),
    })
}

fn write_atomic(dir: &Path, final_path: &Path, suffix: &str, bytes: &[u8]) -> Result<()> {
    ensure_not_symlink(final_path)?;
    let pid = std::process::id();
    let seq = NEXT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let base_name = final_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("asset");
    let tmp_path = dir.join(format!(".{base_name}.{pid}.{seq}.{suffix}.tmp"));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)?;
    if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = files::remove(&tmp_path);
        return Err(err.into());
    }
    drop(file);
    if let Err(err) = files::replace(&tmp_path, final_path) {
        let _ = files::remove(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

fn is_storage_full(error: &(dyn std::error::Error + 'static)) -> bool {
    if let Some(io_err) = error.downcast_ref::<std::io::Error>() {
        // OS error 28 is ENOSPC on Unix; 112 is ERROR_DISK_FULL on Windows.
        return matches!(io_err.kind(), ErrorKind::StorageFull)
            || matches!(io_err.raw_os_error(), Some(28) | Some(112));
    }
    false
}

/// Returns true only when both `.meta` and `.bin` exist as valid non-symlink regular files
/// whose metadata parses, whose byte length matches, and whose SHA-256 equals `id`.
fn is_healthy_pair(meta: &Path, bin: &Path, id: &str) -> bool {
    let Ok(meta_stat) = fs::symlink_metadata(meta) else {
        return false;
    };
    let Ok(bin_stat) = fs::symlink_metadata(bin) else {
        return false;
    };
    if meta_stat.file_type().is_symlink()
        || !meta_stat.is_file()
        || bin_stat.file_type().is_symlink()
        || !bin_stat.is_file()
    {
        return false;
    }
    let Ok(raw) = fs::read_to_string(meta) else {
        return false;
    };
    let Ok(parsed) = parse_meta(id, &raw) else {
        return false;
    };
    if bin_stat.len() != parsed.byte_length {
        return false;
    }
    let Ok(existing_bytes) = fs::read(bin) else {
        return false;
    };
    existing_bytes.len() as u64 == parsed.byte_length && sha256_hex(&existing_bytes) == id
}

fn check_regular_file(path: &Path) -> Result<Option<u64>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Err("Symlinks are not permitted in campaign asset storage.".into())
        }
        Ok(meta) if !meta.is_file() => Err("Asset storage entry is not a regular file.".into()),
        Ok(meta) => Ok(Some(meta.len())),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

pub fn put_asset(
    campaigns_root: &Path,
    campaign_id: &str,
    id: &str,
    bytes: &[u8],
    mime_type: &str,
    created_at: &str,
) -> Result<PutAssetResult> {
    if !is_sha256_hex(id) {
        return Ok(PutAssetResult::Invalid {
            reason: "Invalid asset ID.".into(),
        });
    }
    if bytes.is_empty() {
        return Ok(PutAssetResult::Invalid {
            reason: "The selected file is empty.".into(),
        });
    }
    if bytes.len() > MAX_ASSET_BYTES {
        return Ok(PutAssetResult::Invalid {
            reason: "Asset exceeds maximum allowed size.".into(),
        });
    }
    let normalized_mime = mime_type.trim().to_ascii_lowercase();
    if !is_allowed_mime(&normalized_mime) {
        return Ok(PutAssetResult::Invalid {
            reason: format!("Unsupported file type: {normalized_mime}."),
        });
    }
    if !is_single_line(created_at) {
        return Ok(PutAssetResult::Invalid {
            reason: "Invalid asset metadata.".into(),
        });
    }
    if sha256_hex(bytes) != id {
        return Ok(PutAssetResult::Invalid {
            reason: format!("Asset bytes do not match declared SHA-256 \"{id}\"."),
        });
    }

    ensure_campaign_exists(campaigns_root, campaign_id)?;
    let lock = campaign_lock(campaign_id);
    let _guard = lock_campaign(&lock);

    let dir = assets_dir(campaigns_root, campaign_id)?;
    let bin = bin_path(&dir, id);
    let meta = meta_path(&dir, id);
    ensure_not_symlink(&bin)?;
    ensure_not_symlink(&meta)?;

    if is_healthy_pair(&meta, &bin, id) {
        return Ok(PutAssetResult::Saved { deduplicated: true });
    }

    if let Err(err) = fs::create_dir_all(&dir) {
        let boxed: Box<dyn std::error::Error + Send + Sync> = err.into();
        if is_storage_full(boxed.as_ref()) {
            return Ok(PutAssetResult::StorageFull);
        }
        return Err(boxed);
    }
    // Always persist .bin BEFORE .meta so crashes never expose dangling metadata.
    if let Err(err) = write_atomic(&dir, &bin, "bin", bytes) {
        if is_storage_full(err.as_ref()) {
            return Ok(PutAssetResult::StorageFull);
        }
        return Err(err);
    }
    let encoded_meta = format_meta(bytes.len() as u64, &normalized_mime, created_at);
    if let Err(err) = write_atomic(&dir, &meta, "meta", encoded_meta.as_bytes()) {
        if is_storage_full(err.as_ref()) {
            return Ok(PutAssetResult::StorageFull);
        }
        return Err(err);
    }
    Ok(PutAssetResult::Saved {
        deduplicated: false,
    })
}

pub fn get_asset(campaigns_root: &Path, campaign_id: &str, id: &str) -> Result<ReadAssetResult> {
    if !is_sha256_hex(id) {
        return Ok(ReadAssetResult::Invalid {
            reason: "Invalid asset ID.".into(),
        });
    }
    if !is_uuid(campaign_id) {
        return Err("The campaign ID isn't valid.".into());
    }
    let lock = campaign_lock(campaign_id);
    let _guard = lock_campaign(&lock);

    let dir = assets_dir(campaigns_root, campaign_id)?;
    let meta_file = meta_path(&dir, id);
    let bin_file = bin_path(&dir, id);
    if check_regular_file(&meta_file)?.is_none() {
        return Ok(ReadAssetResult::Missing);
    }
    let meta_raw = match fs::read_to_string(&meta_file) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(ReadAssetResult::Missing),
        Err(err) => return Err(err.into()),
    };
    let metadata = match parse_meta(id, &meta_raw) {
        Ok(parsed) => parsed,
        Err(reason) => return Ok(ReadAssetResult::Corrupt { reason }),
    };
    if check_regular_file(&bin_file)?.is_none() {
        return Ok(ReadAssetResult::Corrupt {
            reason: format!("Asset binary for \"{id}\" is missing."),
        });
    }
    let bytes = match fs::read(&bin_file) {
        Ok(data) => data,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(ReadAssetResult::Corrupt {
                reason: format!("Asset binary for \"{id}\" is missing."),
            });
        }
        Err(err) => return Err(err.into()),
    };
    if bytes.len() as u64 != metadata.byte_length {
        return Ok(ReadAssetResult::Corrupt {
            reason: format!("Asset \"{id}\" byte length does not match metadata."),
        });
    }
    if sha256_hex(&bytes) != id {
        return Ok(ReadAssetResult::Corrupt {
            reason: format!("Asset \"{id}\" failed SHA-256 verification."),
        });
    }
    Ok(ReadAssetResult::Found {
        id: metadata.id,
        bytes,
        byte_length: metadata.byte_length,
        mime_type: metadata.mime_type,
        created_at: metadata.created_at,
    })
}

pub fn has_asset(campaigns_root: &Path, campaign_id: &str, id: &str) -> Result<bool> {
    if !is_sha256_hex(id) {
        return Ok(false);
    }
    if !is_uuid(campaign_id) {
        return Err("The campaign ID isn't valid.".into());
    }
    let lock = campaign_lock(campaign_id);
    let _guard = lock_campaign(&lock);

    let dir = assets_dir(campaigns_root, campaign_id)?;
    let meta_file = meta_path(&dir, id);
    let bin_file = bin_path(&dir, id);
    let Some(_) = check_regular_file(&meta_file)? else {
        return Ok(false);
    };
    let Some(bin_len) = check_regular_file(&bin_file)? else {
        return Ok(false);
    };
    let Ok(raw) = fs::read_to_string(&meta_file) else {
        return Ok(false);
    };
    let Ok(parsed) = parse_meta(id, &raw) else {
        return Ok(false);
    };
    Ok(bin_len == parsed.byte_length)
}

pub fn stat_asset(campaigns_root: &Path, campaign_id: &str, id: &str) -> Result<StatAssetResult> {
    if !is_sha256_hex(id) {
        return Ok(StatAssetResult::Invalid {
            reason: "Invalid asset ID.".into(),
        });
    }
    if !is_uuid(campaign_id) {
        return Err("The campaign ID isn't valid.".into());
    }
    let lock = campaign_lock(campaign_id);
    let _guard = lock_campaign(&lock);

    let dir = assets_dir(campaigns_root, campaign_id)?;
    let meta_file = meta_path(&dir, id);
    let bin_file = bin_path(&dir, id);
    if check_regular_file(&meta_file)?.is_none() {
        return Ok(StatAssetResult::Missing);
    }
    let meta_raw = match fs::read_to_string(&meta_file) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(StatAssetResult::Missing),
        Err(err) => return Err(err.into()),
    };
    let metadata = match parse_meta(id, &meta_raw) {
        Ok(parsed) => parsed,
        Err(reason) => return Ok(StatAssetResult::Corrupt { reason }),
    };
    let Some(bin_len) = check_regular_file(&bin_file)? else {
        return Ok(StatAssetResult::Corrupt {
            reason: format!("Asset binary for \"{id}\" is missing."),
        });
    };
    if bin_len != metadata.byte_length {
        return Ok(StatAssetResult::Corrupt {
            reason: format!("Asset \"{id}\" byte length does not match metadata."),
        });
    }
    Ok(StatAssetResult::Found { metadata })
}

pub fn list_assets(campaigns_root: &Path, campaign_id: &str) -> Result<Vec<AssetMetadata>> {
    if !is_uuid(campaign_id) {
        return Err("The campaign ID isn't valid.".into());
    }
    let lock = campaign_lock(campaign_id);
    let _guard = lock_campaign(&lock);

    let dir = assets_dir(campaigns_root, campaign_id)?;
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };
    let mut found = Vec::new();
    for entry in entries {
        let path = entry?.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(id) = name.strip_suffix(".meta") else {
            continue;
        };
        if !is_sha256_hex(id) {
            continue;
        }
        let Ok(Some(_)) = check_regular_file(&path) else {
            continue;
        };
        let Ok(Some(bin_len)) = check_regular_file(&bin_path(&dir, id)) else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        if let Ok(metadata) = parse_meta(id, &raw)
            && bin_len == metadata.byte_length
        {
            found.push(metadata);
        }
    }
    found.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(found)
}

pub fn delete_asset(
    campaigns_root: &Path,
    campaign_id: &str,
    id: &str,
) -> Result<DeleteAssetResult> {
    if !is_sha256_hex(id) {
        return Ok(DeleteAssetResult::Invalid {
            reason: "Invalid asset ID.".into(),
        });
    }
    if !is_uuid(campaign_id) {
        return Err("The campaign ID isn't valid.".into());
    }
    let lock = campaign_lock(campaign_id);
    let _guard = lock_campaign(&lock);

    let dir = assets_dir(campaigns_root, campaign_id)?;
    let meta = meta_path(&dir, id);
    let bin = bin_path(&dir, id);
    ensure_not_symlink(&meta)?;
    ensure_not_symlink(&bin)?;

    let existed = meta.exists() || bin.exists();
    if !existed {
        return Ok(DeleteAssetResult::Missing);
    }
    // Remove metadata first so a partial delete never leaves metadata pointing to gone bytes.
    files::remove(&meta)?;
    files::remove(&bin)?;
    files::sync_folder(&dir)?;
    Ok(DeleteAssetResult::Deleted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::thread;

    const C1: &str = "11111111-1111-4111-8111-111111111111";
    const C2: &str = "22222222-2222-4222-8222-222222222222";
    const C3: &str = "33333333-3333-4333-8333-333333333333";

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(label: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("sable-assets-{}-{label}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            Self(path)
        }

        fn init_campaign(&self, campaign_id: &str) {
            let folder = self.0.join(campaign_id);
            fs::create_dir_all(&folder).unwrap();
            File::create(folder.join(DATABASE)).unwrap();
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn sha256_matches_standard_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn lifecycle_deduplication_and_isolation() {
        let root = TempRoot::new("lifecycle");
        root.init_campaign(C1);
        root.init_campaign(C2);
        let sample = b"\x89PNG\r\n\x1a\n1234";
        let hash_a = sha256_hex(sample);
        let t1 = "2026-12-29T10:00:00.000Z";
        let t2 = "2026-12-29T11:00:00.000Z";

        assert_eq!(list_assets(&root.0, C1).unwrap(), vec![]);
        assert!(!has_asset(&root.0, C1, &hash_a).unwrap());
        assert_eq!(
            get_asset(&root.0, C1, &hash_a).unwrap(),
            ReadAssetResult::Missing
        );

        assert_eq!(
            put_asset(&root.0, C1, &hash_a, sample, "image/png", t1).unwrap(),
            PutAssetResult::Saved {
                deduplicated: false
            }
        );
        assert_eq!(
            put_asset(&root.0, C1, &hash_a, sample, "image/png", t2).unwrap(),
            PutAssetResult::Saved { deduplicated: true }
        );
        assert!(has_asset(&root.0, C1, &hash_a).unwrap());
        assert!(!has_asset(&root.0, C2, &hash_a).unwrap());
        assert_eq!(list_assets(&root.0, C2).unwrap(), vec![]);

        let stat = stat_asset(&root.0, C1, &hash_a).unwrap();
        assert_eq!(
            stat,
            StatAssetResult::Found {
                metadata: AssetMetadata {
                    id: hash_a.clone(),
                    byte_length: sample.len() as u64,
                    mime_type: "image/png".into(),
                    created_at: t1.into(),
                }
            }
        );

        let read = get_asset(&root.0, C1, &hash_a).unwrap();
        assert_eq!(
            read,
            ReadAssetResult::Found {
                id: hash_a.clone(),
                bytes: sample.to_vec(),
                byte_length: sample.len() as u64,
                mime_type: "image/png".into(),
                created_at: t1.into(),
            }
        );

        assert_eq!(
            delete_asset(&root.0, C1, &hash_a).unwrap(),
            DeleteAssetResult::Deleted
        );
        assert_eq!(
            delete_asset(&root.0, C1, &hash_a).unwrap(),
            DeleteAssetResult::Missing
        );
        assert!(!has_asset(&root.0, C1, &hash_a).unwrap());
    }

    #[test]
    fn rejects_invalid_ids_mime_hash_mismatch_and_missing_campaign() {
        let root = TempRoot::new("invalid");
        root.init_campaign(C1);
        let sample = b"ok";
        let hash = sha256_hex(sample);
        let wrong_hash = sha256_hex(b"other");

        assert!(put_asset(&root.0, "../escape", &hash, sample, "image/png", "t").is_err());
        // Missing campaign (C3 has no campaign.db) must not create assets/.
        assert!(put_asset(&root.0, C3, &hash, sample, "image/png", "t").is_err());
        assert!(!root.0.join(C3).exists());

        assert!(matches!(
            put_asset(&root.0, C1, "../bad", sample, "image/png", "t").unwrap(),
            PutAssetResult::Invalid { .. }
        ));
        assert!(matches!(
            put_asset(&root.0, C1, &wrong_hash, sample, "image/png", "t").unwrap(),
            PutAssetResult::Invalid { .. }
        ));
        assert!(matches!(
            put_asset(&root.0, C1, &hash, b"", "image/png", "t").unwrap(),
            PutAssetResult::Invalid { .. }
        ));
        assert!(matches!(
            put_asset(&root.0, C1, &hash, sample, "text/html", "t").unwrap(),
            PutAssetResult::Invalid { .. }
        ));
        assert!(matches!(
            get_asset(&root.0, C1, "not-a-hash").unwrap(),
            ReadAssetResult::Invalid { .. }
        ));
        assert!(!has_asset(&root.0, C1, "not-a-hash").unwrap());
    }

    #[test]
    fn handles_incomplete_pairs_corrupt_meta_and_heals_corrupt_binary() {
        let root = TempRoot::new("corrupt");
        root.init_campaign(C1);
        let sample = b"hello-world";
        let hash = sha256_hex(sample);
        let t1 = "2026-12-29T10:00:00.000Z";
        put_asset(&root.0, C1, &hash, sample, "text/plain", t1).unwrap();
        let dir = root.0.join(C1).join(ASSETS_DIR);

        // 1. Missing .bin with existing .meta -> excluded from list, has=false, get/stat=Corrupt.
        fs::remove_file(bin_path(&dir, &hash)).unwrap();
        assert!(!has_asset(&root.0, C1, &hash).unwrap());
        assert_eq!(list_assets(&root.0, C1).unwrap(), vec![]);
        assert!(matches!(
            get_asset(&root.0, C1, &hash).unwrap(),
            ReadAssetResult::Corrupt { .. }
        ));
        assert!(matches!(
            stat_asset(&root.0, C1, &hash).unwrap(),
            StatAssetResult::Corrupt { .. }
        ));
        assert_eq!(
            delete_asset(&root.0, C1, &hash).unwrap(),
            DeleteAssetResult::Deleted
        );

        // 2. Existing .bin with missing .meta -> treated as missing; delete cleans orphan .bin.
        fs::write(bin_path(&dir, &hash), sample).unwrap();
        assert!(!has_asset(&root.0, C1, &hash).unwrap());
        assert_eq!(list_assets(&root.0, C1).unwrap(), vec![]);
        assert_eq!(
            get_asset(&root.0, C1, &hash).unwrap(),
            ReadAssetResult::Missing
        );
        assert_eq!(
            delete_asset(&root.0, C1, &hash).unwrap(),
            DeleteAssetResult::Deleted
        );
        assert!(!bin_path(&dir, &hash).exists());

        // 3. Corrupt .meta -> excluded from list, get/stat=Corrupt.
        put_asset(&root.0, C1, &hash, sample, "text/plain", t1).unwrap();
        fs::write(meta_path(&dir, &hash), "not-valid-meta").unwrap();
        assert_eq!(list_assets(&root.0, C1).unwrap(), vec![]);
        assert!(matches!(
            stat_asset(&root.0, C1, &hash).unwrap(),
            StatAssetResult::Corrupt { .. }
        ));
        assert!(matches!(
            get_asset(&root.0, C1, &hash).unwrap(),
            ReadAssetResult::Corrupt { .. }
        ));

        // 4. Corrupt existing .bin (same length, bad SHA-256) healed on re-upload.
        put_asset(&root.0, C1, &hash, sample, "text/plain", t1).unwrap();
        fs::write(bin_path(&dir, &hash), b"HELLO-WORLD").unwrap();
        assert!(matches!(
            get_asset(&root.0, C1, &hash).unwrap(),
            ReadAssetResult::Corrupt { .. }
        ));
        assert_eq!(
            put_asset(&root.0, C1, &hash, sample, "text/plain", t1).unwrap(),
            PutAssetResult::Saved {
                deduplicated: false
            }
        );
        assert!(matches!(
            get_asset(&root.0, C1, &hash).unwrap(),
            ReadAssetResult::Found { .. }
        ));
    }

    #[test]
    fn concurrent_puts_gets_and_deletes_stay_consistent_without_tmp_leaks() {
        let root = TempRoot::new("concurrent");
        root.init_campaign(C1);
        let sample = vec![0x42u8; 64 * 1024];
        let hash = sha256_hex(&sample);

        // Concurrent puts of the same asset.
        let mut putters = Vec::new();
        for _ in 0..8 {
            let root_path = root.0.clone();
            let data = sample.clone();
            let id = hash.clone();
            putters.push(thread::spawn(move || {
                put_asset(
                    &root_path,
                    C1,
                    &id,
                    &data,
                    "application/pdf",
                    "2026-12-29T10:00:00.000Z",
                )
                .unwrap()
            }));
        }
        for handle in putters {
            assert!(matches!(
                handle.join().unwrap(),
                PutAssetResult::Saved { .. }
            ));
        }
        assert!(matches!(
            get_asset(&root.0, C1, &hash).unwrap(),
            ReadAssetResult::Found { .. }
        ));

        // Concurrent put / get / delete never yields misleading Corrupt.
        let mut workers = Vec::new();
        for i in 0..6 {
            let root_path = root.0.clone();
            let data = sample.clone();
            let id = hash.clone();
            workers.push(thread::spawn(move || {
                for _ in 0..10 {
                    match i % 3 {
                        0 => {
                            let res = put_asset(
                                &root_path,
                                C1,
                                &id,
                                &data,
                                "application/pdf",
                                "2026-12-29T10:00:00.000Z",
                            )
                            .unwrap();
                            assert!(matches!(res, PutAssetResult::Saved { .. }));
                        }
                        1 => {
                            let res = get_asset(&root_path, C1, &id).unwrap();
                            assert!(matches!(
                                res,
                                ReadAssetResult::Found { .. } | ReadAssetResult::Missing
                            ));
                        }
                        _ => {
                            let res = delete_asset(&root_path, C1, &id).unwrap();
                            assert!(matches!(
                                res,
                                DeleteAssetResult::Deleted | DeleteAssetResult::Missing
                            ));
                        }
                    }
                }
            }));
        }
        for handle in workers {
            handle.join().unwrap();
        }

        let dir = root.0.join(C1).join(ASSETS_DIR);
        if dir.exists() {
            for entry in fs::read_dir(dir).unwrap() {
                let name = entry.unwrap().file_name().to_string_lossy().into_owned();
                assert!(!name.ends_with(".tmp"), "leftover tmp file: {name}");
            }
        }
    }

    #[test]
    fn atomic_replace_over_existing_destination_preserves_complete_file() {
        let root = TempRoot::new("replace");
        fs::create_dir_all(&root.0).unwrap();
        let target = root.0.join("target.bin");
        fs::write(&target, b"old-data").unwrap();
        write_atomic(&root.0, &target, "bin", b"new-data").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new-data");
        for entry in fs::read_dir(&root.0).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().into_owned();
            assert!(!name.ends_with(".tmp"), "leftover tmp file: {name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_in_assets_directory() {
        use std::os::unix::fs::symlink;
        let root = TempRoot::new("symlink");
        root.init_campaign(C1);
        let outside = root.0.join("outside.bin");
        fs::write(&outside, b"secret").unwrap();
        let dir = root.0.join(C1).join(ASSETS_DIR);
        fs::create_dir_all(&dir).unwrap();
        let hash = sha256_hex(b"secret");
        symlink(&outside, bin_path(&dir, &hash)).unwrap();

        assert!(put_asset(&root.0, C1, &hash, b"secret", "text/plain", "t").is_err());
        assert!(delete_asset(&root.0, C1, &hash).is_err());
        assert_eq!(fs::read(&outside).unwrap(), b"secret");
    }
}
