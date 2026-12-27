use std::{
    ffi::OsString,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

use tauri::{Manager, Runtime};
use tauri_plugin_fs::FsExt;

fn temporary_path(path: &Path) -> PathBuf {
    let mut temporary = OsString::from(path);
    temporary.push(".tmp");
    temporary.into()
}

/// Keeps page scripts away from a private file, whatever its path contains.
///
/// The deny entries in the app's capabilities are read as patterns, so they
/// miss a path with characters such as brackets.
pub fn hide_from_page<R: Runtime>(app: &impl Manager<R>, path: &Path) -> tauri::Result<()> {
    app.fs_scope().forbid_file(path)?;
    app.fs_scope().forbid_file(temporary_path(path))
}

/// Closes a folder to other users. Windows profile folders already are.
pub fn restrict_folder_to_owner(folder: &Path) -> io::Result<()> {
    fs::create_dir_all(folder)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(folder, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Replaces a file in one step, readable only by its owner.
pub fn write(path: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(directory) = path.parent() {
        fs::create_dir_all(directory)?;
    }

    // A leftover would keep its own permissions, so always start a new file.
    let temporary = temporary_path(path);
    match fs::remove_file(&temporary) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

    let mut file = options.open(&temporary)?;
    file.write_all(contents)?;
    file.flush()?;
    fs::rename(temporary, path)
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    use super::*;

    static DIRECTORY_ID: AtomicU64 = AtomicU64::new(0);

    fn temporary_directory(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "trace-private-file-{}-{}/{name}",
            std::process::id(),
            DIRECTORY_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&directory).expect("temporary directory");
        fs::canonicalize(directory).expect("canonical temporary directory")
    }

    #[cfg(unix)]
    #[test]
    fn a_leftover_temporary_file_does_not_widen_who_can_read_the_result() {
        use std::os::unix::fs::PermissionsExt;

        let file = temporary_directory("data").join("list.json");
        let leftover = file.with_extension("json.tmp");
        fs::write(&leftover, "old").expect("leftover");
        fs::set_permissions(&leftover, fs::Permissions::from_mode(0o644)).expect("mode");

        write(&file, b"new").expect("written");

        assert_eq!(fs::read(&file).expect("file"), b"new");
        let mode = fs::metadata(&file).expect("file").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_is_closed_to_other_users_without_creating_files_in_it() {
        use std::os::unix::fs::PermissionsExt;

        let folder = temporary_directory("data").join("app");

        restrict_folder_to_owner(&folder).expect("restricted");

        let mode = fs::metadata(&folder).expect("folder").permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        assert_eq!(fs::read_dir(&folder).expect("folder").count(), 0);
    }

    // Needs a mock app; see the note in Cargo.toml.
    #[cfg(not(windows))]
    #[test]
    fn the_page_cannot_reach_the_file_under_a_folder_it_may_read() {
        use tauri_plugin_fs::FsExt;

        // Brackets mean something in a scope pattern, so the path needs escaping.
        let directory = temporary_directory("dev[1]");
        let file = directory.join("list.json");
        let other = directory.join("other.json");
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_fs::init())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        app.fs_scope()
            .allow_directory(&directory, true)
            .expect("allowed");

        hide_from_page(&app, &file).expect("hidden");

        assert!(app.fs_scope().is_forbidden(&file));
        assert!(!app.fs_scope().is_allowed(&file));
        assert!(!app.fs_scope().is_allowed(directory.join("list.json.tmp")));
        assert!(app.fs_scope().is_allowed(&other));
    }
}
