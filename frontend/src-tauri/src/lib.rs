mod desktop_http;
mod device_identity;
mod device_protocol;
mod device_socket;
mod folder_picker;
mod granted_folders;
mod keep_active;
mod local_database;
mod notification_stream;
mod private_file;
mod review_files;
mod session_cookies;
mod telemetry;
mod webdriver_automation;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let migrations = vec![
        tauri_plugin_sql::Migration {
            version: 1,
            description: "create desktop project storage",
            sql: include_str!("../migrations/001_desktop_projects.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 2,
            description: "prevent duplicate local projects",
            sql: include_str!("../migrations/002_local_project_uniqueness.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 3,
            description: "allow local projects to retain a backend identity",
            sql: include_str!("../migrations/003_local_project_api_identity.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 4,
            description: "store local review snapshots and remediation confirmation state",
            sql: include_str!("../migrations/004_local_review_state.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 5,
            description: "store compressed desktop-only telemetry",
            sql: include_str!("../migrations/005_local_desktop_telemetry.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 6,
            description: "retain the newest desktop telemetry entries",
            sql: include_str!("../migrations/006_desktop_telemetry_retention.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 7,
            description: "keep loaded data for the next launch",
            sql: include_str!("../migrations/007_query_cache.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 8,
            description: "keep a map of each local folder's code",
            sql: include_str!("../migrations/008_code_maps.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
    ];

    let mut context: tauri::Context = tauri::generate_context!();
    let automation_windows = webdriver_automation::defer_windows(context.config_mut());

    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            desktop_http::desktop_http_request,
            notification_stream::desktop_notifications_open,
            notification_stream::desktop_notifications_close,
            device_identity::desktop_device_id,
            device_socket::desktop_device_open,
            device_socket::desktop_device_send,
            device_socket::desktop_device_close,
            keep_active::desktop_keep_active,
            review_files::desktop_snapshot_list_paths,
            review_files::desktop_snapshot_read_file,
            review_files::desktop_snapshot_source_paths,
            review_files::desktop_snapshot_search,
            review_files::desktop_snapshot_delete,
            review_files::desktop_snapshot_prune,
            folder_picker::pick_local_folder,
            folder_picker::reconnect_local_folder,
            folder_picker::has_local_folder_access,
            folder_picker::forget_local_folder,
            folder_picker::validate_local_folder,
            folder_picker::capture_local_source_snapshot,
            folder_picker::create_local_review_copy,
            folder_picker::apply_local_remediation,
            folder_picker::restore_local_remediation,
            telemetry::desktop_telemetry_platform,
            telemetry::compress_desktop_telemetry,
            local_database::execute_local_transaction,
            local_database::wipe_local_cache
        ])
        .plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:trace.db", migrations)
                .build(),
        )
        .setup(move |app| {
            // The database holds findings. A failure here must not stop the app:
            // the system already keeps other users out of the parent folder.
            let _ = private_file::restrict_folder_to_owner(&app.path().app_config_dir()?);
            let app_data = app.path().app_data_dir()?;
            let cookies = app_data.join("session-cookies.json");
            let granted = app_data.join("granted-folders.json");
            private_file::hide_from_page(app, &cookies)?;
            private_file::hide_from_page(app, &granted)?;
            app.manage(desktop_http::DesktopHttp::open(cookies)?);
            app.manage(device_socket::DeviceSocket::default());
            app.manage(keep_active::KeepActive::default());
            let folders = granted_folders::GrantedFolders::load(granted);
            granted_folders::restore(app, &folders);
            app.manage(folders);
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            webdriver_automation::open_windows(app, &automation_windows)?;
            Ok(())
        })
        .run(context)
        .expect("error while building tauri application");
}
