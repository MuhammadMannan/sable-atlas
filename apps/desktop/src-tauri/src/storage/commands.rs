//! What the webview may ask for.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use tauri::State;

use super::assets::{
    self, AssetMetadata, DeleteAssetResult, PutAssetResult, ReadAssetResult, StatAssetResult,
};
use super::campaign::{Campaign, Cleanup, Loaded, Needed, OpenStatus, SaveStatus, Writes};
use super::catalog::{Entry, NewEntry};
use super::contents::{Archived, Contents, Note, Salvaged};
use super::device::{self, Device};
use super::inspect::{self, Found, Inspection};
use super::layout::{DEVICE_LAYOUTS, LAYOUTS};
use super::recovery::{self, Recovery};

type Result<T> = std::result::Result<T, String>;
type OpenCampaigns = HashMap<String, Campaign>;

pub struct Storage {
    pub(super) root: PathBuf,
    open: Mutex<OpenCampaigns>,
}

impl Storage {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            open: Mutex::default(),
        }
    }

    pub(super) fn campaigns(&self) -> MutexGuard<'_, OpenCampaigns> {
        // SQLite rolls back whatever a panic interrupted, so the map stays usable.
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn with<T>(
        &self,
        id: &str,
        action: impl FnOnce(
            &mut Campaign,
        ) -> std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>,
    ) -> Result<T> {
        let mut campaigns = self.campaigns();
        let campaign = campaigns.get_mut(id).ok_or("The campaign isn't open.")?;
        action(campaign).map_err(|error| error.to_string())
    }

    pub(super) fn open(&self, id: &str, layouts: Vec<String>) -> Result<OpenStatus> {
        if !is_uuid(id) {
            return Err("The campaign ID isn't valid.".into());
        }
        let mut campaigns = self.campaigns();
        // The page may have been reloaded without closing its campaign.
        if let Some(campaign) = campaigns.get(id) {
            return Ok(match campaign.is_migrating() {
                true => OpenStatus::Migrated,
                false => OpenStatus::Open,
            });
        }
        let (status, campaign) =
            Campaign::open(&self.root.join(id), layouts).map_err(|error| error.to_string())?;
        campaigns.extend(campaign.map(|campaign| (id.to_owned(), campaign)));
        Ok(status)
    }
}

/// The device database of this copy of the app, once it is open.
pub struct DeviceStorage {
    pub(super) root: PathBuf,
    open: Mutex<Option<Device>>,
    /// Always locked after `open`.
    recovery: Mutex<Option<Recovery>>,
}

#[derive(Serialize)]
pub struct BegunRecovery {
    status: recovery::Status,
    salvaged: Option<Salvaged>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedDevice {
    status: device::Status,
    installation_id: Option<String>,
    created: bool,
}

impl DeviceStorage {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            open: Mutex::default(),
            recovery: Mutex::default(),
        }
    }

    pub(super) fn device(&self) -> MutexGuard<'_, Option<Device>> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn recovery(&self) -> MutexGuard<'_, Option<Recovery>> {
        self.recovery.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn open(&self, root: &Path, layouts: &[&str], id: &str) -> Result<OpenedDevice> {
        let mut open = self.device();
        // The page was reloaded during a recovery, which can't be finished any more.
        *self.recovery() = None;
        // The page may have been reloaded without closing it. Whatever it was changing then
        // has ended, and its marks are still in the catalog.
        let (status, created) = if let Some(device) = open.as_mut() {
            device.updating.clear();
            (device::Status::Open, false)
        } else {
            let opened = Device::open(root, layouts, id, device::WAIT_FOR_SETUP)
                .map_err(|error| error.to_string())?;
            *open = opened.device;
            (opened.status, opened.created)
        };
        Ok(OpenedDevice {
            status,
            installation_id: open.as_ref().map(|device| device.installation_id.clone()),
            created,
        })
    }

    pub(super) fn begin_recovery(&self, root: &Path, layouts: &[&str]) -> Result<BegunRecovery> {
        let open = self.device();
        let mut current = self.recovery();
        *current = None;
        if open.is_some() {
            return Ok(BegunRecovery {
                status: recovery::Status::InUse,
                salvaged: None,
            });
        }
        let begun = Recovery::begin(root, layouts, device::WAIT_FOR_SETUP)
            .map_err(|error| error.to_string())?;
        let (recovery, salvaged) = begun.found.unzip();
        *current = recovery;
        Ok(BegunRecovery {
            status: begun.status,
            salvaged,
        })
    }
}

fn with_device<T>(
    storage: &DeviceStorage,
    action: impl FnOnce(&mut Device) -> super::campaign::Result<T>,
) -> Result<T> {
    let mut open = storage.device();
    let device = open.as_mut().ok_or("The device database isn't open.")?;
    action(device).map_err(|error| error.to_string())
}

/// A campaign ID becomes a folder name, so only a lowercase UUID will do.
pub(super) fn is_uuid(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(index, char)| match index {
            8 | 13 | 18 | 23 => char == '-',
            _ => matches!(char, '0'..='9' | 'a'..='f'),
        })
}

#[tauri::command(async)]
pub fn open_campaign(storage: State<Storage>, campaign: &str) -> Result<OpenStatus> {
    storage.open(campaign, LAYOUTS.iter().map(ToString::to_string).collect())
}

#[tauri::command(async)]
pub fn finish_migration(
    storage: State<Storage>,
    campaign: &str,
    accept: bool,
) -> Result<OpenStatus> {
    let mut campaigns = storage.campaigns();
    let migrated = campaigns
        .remove(campaign)
        .ok_or("The campaign isn't open.")?;
    let (status, opened) = migrated
        .finish_migration(accept)
        .map_err(|error| error.to_string())?;
    campaigns.extend(opened.map(|opened| (campaign.to_owned(), opened)));
    Ok(status)
}

#[tauri::command(async)]
pub fn close_campaign(storage: State<Storage>, campaign: &str) {
    storage.campaigns().remove(campaign);
}

#[tauri::command(async)]
pub fn get_records(
    storage: State<Storage>,
    campaign: &str,
    ids: Vec<String>,
) -> Result<Vec<String>> {
    storage.with(campaign, |open| open.records(&ids))
}

#[tauri::command(async)]
pub fn query_records(
    storage: State<Storage>,
    campaign: &str,
    of_type: Option<&str>,
) -> Result<Vec<String>> {
    storage.with(campaign, |open| open.query(of_type))
}

#[tauri::command(async)]
pub fn record_history(
    storage: State<Storage>,
    campaign: &str,
    record_id: &str,
) -> Result<Vec<String>> {
    storage.with(campaign, |open| open.history(record_id))
}

#[tauri::command(async)]
pub fn changed_records(storage: State<Storage>, campaign: &str) -> Result<Vec<String>> {
    storage.with(campaign, |open| open.changed_records())
}

#[tauri::command(async)]
pub fn load_for_change(storage: State<Storage>, campaign: &str, needed: Needed) -> Result<Loaded> {
    storage.with(campaign, |open| open.load(&needed))
}

#[tauri::command(async)]
pub fn save_change(storage: State<Storage>, campaign: &str, writes: Writes) -> Result<SaveStatus> {
    storage.with(campaign, |open| open.save(&writes))
}

#[tauri::command(async)]
pub fn finish_erasing(storage: State<Storage>, campaign: &str) -> Result<Cleanup> {
    storage.with(campaign, |open| open.clean_up())
}

/// `proposed_id` becomes the installation ID only if this creates the database.
#[tauri::command(async)]
pub fn open_device(storage: State<DeviceStorage>, proposed_id: &str) -> Result<OpenedDevice> {
    storage.open(&storage.root, DEVICE_LAYOUTS, proposed_id)
}

#[tauri::command(async)]
pub fn take_change_number(storage: State<DeviceStorage>) -> Result<i64> {
    with_device(&storage, Device::take_number)
}

#[tauri::command(async)]
pub fn catalog_entries(storage: State<DeviceStorage>) -> Result<Vec<Entry>> {
    with_device(&storage, |device| device.entries())
}

#[tauri::command(async)]
pub fn mark_catalog(storage: State<DeviceStorage>, campaigns: Vec<String>) -> Result<()> {
    with_device(&storage, |device| device.mark_for_check(&campaigns))
}

/// Returns a token for the entry, or nothing if someone else is changing the campaign.
#[tauri::command(async)]
pub fn lock_entry(storage: State<DeviceStorage>, campaign: &str) -> Result<Option<u32>> {
    with_device(&storage, |device| device.lock_entry(campaign))
}

#[tauri::command(async)]
pub fn read_entry(storage: State<DeviceStorage>, token: u32) -> Result<Option<Entry>> {
    with_device(&storage, |device| device.read_entry(token))
}

#[tauri::command(async)]
pub fn save_entry(storage: State<DeviceStorage>, token: u32, entry: NewEntry) -> Result<()> {
    with_device(&storage, |device| device.save_entry(token, &entry))
}

#[tauri::command(async)]
pub fn remove_entry(storage: State<DeviceStorage>, token: u32) -> Result<()> {
    with_device(&storage, |device| device.remove_entry(token))
}

#[tauri::command(async)]
pub fn unlock_entry(storage: State<DeviceStorage>, token: u32) -> Result<()> {
    with_device(&storage, |device| device.unlock_entry(token))
}

#[tauri::command(async)]
pub fn device_notes(storage: State<DeviceStorage>) -> Result<Vec<Note>> {
    with_device(&storage, |device| device.notes())
}

#[tauri::command(async)]
pub fn save_device_note(storage: State<DeviceStorage>, note: Note) -> Result<()> {
    with_device(&storage, |device| device.save_note(&note))
}

#[tauri::command(async)]
pub fn archived_campaigns(storage: State<DeviceStorage>) -> Result<Vec<Archived>> {
    with_device(&storage, |device| device.archived())
}

#[tauri::command(async)]
pub fn set_campaign_archived(
    storage: State<DeviceStorage>,
    campaign: &str,
    member_id: &str,
    archived: bool,
    at: &str,
) -> Result<()> {
    with_device(&storage, |device| {
        device.set_archived(campaign, member_id, archived, at)
    })
}

#[tauri::command(async)]
pub fn find_campaigns(storage: State<Storage>) -> Result<Found> {
    inspect::find(&storage.root).map_err(|error| error.to_string())
}

/// Looks at a campaign without opening it for use. Doesn't create, migrate or change one.
#[tauri::command(async)]
pub fn inspect_campaign(storage: State<Storage>, campaign: &str) -> Result<Inspection> {
    if !is_uuid(campaign) {
        return Err("The campaign ID isn't valid.".into());
    }
    inspect::inspect(&storage.root.join(campaign), campaign, LAYOUTS.len())
        .map_err(|error| error.to_string())
}

/// Keeps other copies of the app out until `finish_recovery` or `end_recovery`.
#[tauri::command(async)]
pub fn begin_recovery(storage: State<DeviceStorage>) -> Result<BegunRecovery> {
    storage.begin_recovery(&storage.root, DEVICE_LAYOUTS)
}

#[tauri::command(async)]
pub fn finish_recovery(
    storage: State<DeviceStorage>,
    proposed_id: &str,
    contents: Contents,
) -> Result<()> {
    let mut current = storage.recovery();
    let recovery = current.take().ok_or("The recovery has ended.")?;
    recovery
        .finish(DEVICE_LAYOUTS, proposed_id, &contents)
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn end_recovery(storage: State<DeviceStorage>) {
    *storage.recovery() = None;
}

#[tauri::command(async)]
pub fn close_device(storage: State<DeviceStorage>) {
    *storage.device() = None;
}

#[tauri::command(async)]
pub fn put_campaign_asset(
    storage: State<Storage>,
    campaign: &str,
    id: &str,
    bytes: Vec<u8>,
    mime_type: &str,
    created_at: &str,
) -> Result<PutAssetResult> {
    assets::put_asset(&storage.root, campaign, id, &bytes, mime_type, created_at)
        .map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn get_campaign_asset(
    storage: State<Storage>,
    campaign: &str,
    id: &str,
) -> Result<ReadAssetResult> {
    assets::get_asset(&storage.root, campaign, id).map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn has_campaign_asset(storage: State<Storage>, campaign: &str, id: &str) -> Result<bool> {
    assets::has_asset(&storage.root, campaign, id).map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn stat_campaign_asset(
    storage: State<Storage>,
    campaign: &str,
    id: &str,
) -> Result<StatAssetResult> {
    assets::stat_asset(&storage.root, campaign, id).map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn list_campaign_assets(storage: State<Storage>, campaign: &str) -> Result<Vec<AssetMetadata>> {
    assets::list_assets(&storage.root, campaign).map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn delete_campaign_asset(
    storage: State<Storage>,
    campaign: &str,
    id: &str,
) -> Result<DeleteAssetResult> {
    assets::delete_asset(&storage.root, campaign, id).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::is_uuid;

    #[test]
    fn only_a_lowercase_uuid_can_name_a_folder() {
        assert!(is_uuid("0b9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f60"));
        for id in [
            "",
            "..",
            "../0b9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f",
            "0B9D6F0E-3C1A-4E52-9F7B-2D8C5A1E4F60",
            "0b9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f6/",
            "0b9d6f0e-3c1a-4e52-9f7b-2d8c5a1e4f600",
            "0b9d6f0e03c1a04e5209f7b02d8c5a1e4f60",
        ] {
            assert!(!is_uuid(id), "{id}");
        }
    }
}
