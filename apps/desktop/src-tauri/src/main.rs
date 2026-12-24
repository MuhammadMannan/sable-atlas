// Prevents a console window from opening beside the app on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;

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
    // Opens links in the system browser; capabilities/main.json limits which ones.
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());
    #[cfg(not(feature = "spike"))]
    let builder = builder.invoke_handler(tauri::generate_handler![platform_info]);
    #[cfg(feature = "spike")]
    let builder =
        builder.invoke_handler(tauri::generate_handler![platform_info, save_spike_report]);
    builder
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
