// Prevents a console window from opening beside the app on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod storage;

use serde::Serialize;
use storage::commands as campaigns;
#[cfg(feature = "storage-test")]
use storage::testing;
use tauri::Manager;

#[derive(Serialize)]
struct PlatformInfo {
    os: &'static str,
    arch: &'static str,
    version: &'static str,
}

#[tauri::command]
fn platform_info() -> PlatformInfo {
    PlatformInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        version: env!("CARGO_PKG_VERSION"),
    }
}

/// Writes the report to the path in `SABLE_SPIKE_REPORT`, then quits.
#[cfg(feature = "spike")]
#[tauri::command]
fn save_spike_report(app: tauri::AppHandle, report: String) -> Result<(), String> {
    let path = std::env::var("SABLE_SPIKE_REPORT").map_err(|e| e.to_string())?;
    std::fs::write(path, report).map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

/// Ends a check that never reports. The page has its own time limit, but that can't help
/// if the page itself is stalled or fails to load, so the last resort is native.
#[cfg(feature = "spike")]
fn start_spike_watchdog() {
    const LIMIT_SECS: u64 = 90;
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(LIMIT_SECS));
        let error = format!(
            "No result after {LIMIT_SECS} seconds. The window may be hidden or covered, \
             which can stall the whole page."
        );
        eprintln!("{error}");
        if let Ok(path) = std::env::var("SABLE_SPIKE_REPORT") {
            let _ = std::fs::write(path, format!(r#"{{"error":"{error}"}}"#));
        }
        std::process::exit(1);
    });
}

fn main() {
    #[cfg(feature = "spike")]
    start_spike_watchdog();
    let builder = tauri::Builder::default()
        // Opens links in the system browser; capabilities/main.json limits which ones.
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(not(feature = "storage-test"))]
            let folder = app.path().app_data_dir()?;
            #[cfg(feature = "storage-test")]
            let folder = testing::folder();
            app.manage(campaigns::Storage::new(folder.join("campaigns")));
            app.manage(campaigns::DeviceStorage::new(folder.join("device")));
            Ok(())
        });
    #[cfg(feature = "storage-test")]
    let builder = builder.manage(testing::Readers::default());
    builder
        .invoke_handler(tauri::generate_handler![
            platform_info,
            campaigns::open_campaign,
            campaigns::finish_migration,
            campaigns::close_campaign,
            campaigns::get_records,
            campaigns::query_records,
            campaigns::record_history,
            campaigns::changed_records,
            campaigns::load_for_change,
            campaigns::save_change,
            campaigns::finish_erasing,
            campaigns::open_device,
            campaigns::take_change_number,
            campaigns::close_device,
            campaigns::begin_recovery,
            campaigns::finish_recovery,
            campaigns::end_recovery,
            campaigns::catalog_entries,
            campaigns::mark_catalog,
            campaigns::lock_entry,
            campaigns::read_entry,
            campaigns::save_entry,
            campaigns::remove_entry,
            campaigns::unlock_entry,
            campaigns::device_notes,
            campaigns::save_device_note,
            campaigns::archived_campaigns,
            campaigns::set_campaign_archived,
            campaigns::find_campaigns,
            campaigns::inspect_campaign,
            campaigns::put_campaign_asset,
            campaigns::get_campaign_asset,
            campaigns::has_campaign_asset,
            campaigns::stat_campaign_asset,
            campaigns::list_campaign_assets,
            campaigns::delete_campaign_asset,
            #[cfg(feature = "spike")]
            save_spike_report,
            #[cfg(feature = "storage-test")]
            testing::test_mode,
            #[cfg(feature = "storage-test")]
            testing::test_log,
            #[cfg(feature = "storage-test")]
            testing::test_report,
            #[cfg(feature = "storage-test")]
            testing::test_open,
            #[cfg(feature = "storage-test")]
            testing::test_interrupt,
            #[cfg(feature = "storage-test")]
            testing::test_limit_pages,
            #[cfg(feature = "storage-test")]
            testing::test_read_elsewhere,
            #[cfg(feature = "storage-test")]
            testing::test_block_file,
            #[cfg(feature = "storage-test")]
            testing::test_leave_copies,
            #[cfg(feature = "storage-test")]
            testing::test_raw,
            #[cfg(feature = "storage-test")]
            testing::test_open_device,
            #[cfg(feature = "storage-test")]
            testing::test_change_device,
            #[cfg(feature = "storage-test")]
            testing::test_wait_for_others,
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Sable Atlas");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_info_has_the_shape_the_client_validates() {
        let value = serde_json::to_value(platform_info()).unwrap();
        for key in ["os", "arch", "version"] {
            assert!(value[key].as_str().is_some_and(|s| !s.is_empty()), "{key}");
        }
    }
}
