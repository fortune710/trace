//! Lets msedgedriver attach to debug builds on Windows.
//!
//! msedgedriver asks WebView2 to open its debugging port through `WEBVIEW2_*`
//! environment variables. Current WebView2 runtimes ignore them for this app,
//! and session creation fails with "DevToolsActivePort file doesn't exist".
//! Passing the same values through the WebView2 API makes the port open.

use std::{env, path::PathBuf};

use tauri::{App, Config, WebviewWindowBuilder, utils::config::WindowConfig};

// wry's defaults, which it drops once browser arguments are supplied.
const DEFAULT_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
     --autoplay-policy=no-user-gesture-required";

/// Stops Tauri from opening the configured windows while WebDriver drives a
/// debug build, and returns them for [`open_windows`] to create instead.
pub fn defer_windows(config: &mut Config) -> Vec<WindowConfig> {
    let automated =
        cfg!(all(windows, debug_assertions)) && env::var_os("TAURI_WEBVIEW_AUTOMATION").is_some();
    if !automated {
        return Vec::new();
    }

    let mut deferred = Vec::new();
    for window in config.app.windows.iter_mut().filter(|window| window.create) {
        deferred.push(window.clone());
        window.create = false;
    }
    deferred
}

/// Opens the deferred windows with the settings msedgedriver asked for.
pub fn open_windows(app: &App, windows: &[WindowConfig]) -> tauri::Result<()> {
    let browser_args = env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
    let data_directory = env::var_os("WEBVIEW2_USER_DATA_FOLDER").map(PathBuf::from);

    for window in windows {
        let mut builder = WebviewWindowBuilder::from_config(app.handle(), window)?;
        if let Some(browser_args) = &browser_args {
            builder =
                builder.additional_browser_args(&format!("{DEFAULT_BROWSER_ARGS} {browser_args}"));
        }
        if let Some(data_directory) = &data_directory {
            builder = builder.data_directory(data_directory.clone());
        }
        builder.build()?;
    }
    Ok(())
}
