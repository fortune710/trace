use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
};

use serde::{Deserialize, Serialize};
use tauri::{Manager, Runtime};
use tauri_plugin_fs::FsExt;

use crate::private_file;

/// The folders the user chose in the native picker, saved so Trace can still
/// read them after a restart.
///
/// Only Rust writes this file. The webview can write the local database, so
/// the paths stored there must never grant access.
pub struct GrantedFolders {
    path: PathBuf,
    folders: Mutex<BTreeSet<String>>,
}

#[derive(Default, Deserialize, Serialize)]
struct SavedFolders {
    folders: BTreeSet<String>,
}

impl GrantedFolders {
    /// A missing or damaged file grants nothing.
    pub fn load(path: PathBuf) -> Self {
        let saved: SavedFolders = fs::read(&path)
            .ok()
            .and_then(|contents| serde_json::from_slice(&contents).ok())
            .unwrap_or_default();

        Self {
            path,
            folders: Mutex::new(saved.folders),
        }
    }

    fn folders(&self) -> MutexGuard<'_, BTreeSet<String>> {
        self.folders.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn save(&self, folders: &BTreeSet<String>) -> io::Result<()> {
        let contents = serde_json::to_vec(&SavedFolders {
            folders: folders.clone(),
        })?;
        private_file::write(&self.path, &contents)
    }

    pub fn add(&self, folder: &str) -> io::Result<()> {
        let mut folders = self.folders();
        folders.insert(folder.to_owned());
        self.save(&folders)
    }

    pub fn remove(&self, folder: &str) -> io::Result<()> {
        let mut folders = self.folders();
        folders.remove(folder);
        self.save(&folders)
    }

    /// The saved folders that are safe to grant again.
    ///
    /// A folder that is missing, or now links somewhere else, is skipped but
    /// stays saved, so a remounted drive works at the next launch.
    pub fn restorable(&self) -> Vec<PathBuf> {
        self.folders()
            .iter()
            .map(Path::new)
            .filter(|folder| {
                folder.is_dir() && fs::canonicalize(folder).is_ok_and(|path| path == *folder)
            })
            .map(Path::to_path_buf)
            .collect()
    }
}

/// Gives the app back its access to the saved folders.
pub fn restore<R: Runtime>(app: &impl Manager<R>, folders: &GrantedFolders) {
    for folder in folders.restorable() {
        if let Err(error) = app.fs_scope().allow_directory(folder, true) {
            log::warn!("could not restore access to a project folder: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };

    use super::*;

    static DIRECTORY_ID: AtomicU64 = AtomicU64::new(0);

    fn temporary_directory() -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "trace-granted-folders-{}-{}",
            std::process::id(),
            DIRECTORY_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&directory).expect("temporary directory");
        fs::canonicalize(directory).expect("canonical temporary directory")
    }

    fn folder(parent: &Path, name: &str) -> PathBuf {
        let folder = parent.join(name);
        fs::create_dir_all(&folder).expect("folder");
        folder
    }

    fn text(path: &Path) -> &str {
        path.to_str().expect("UTF-8 path")
    }

    #[test]
    fn remembers_a_chosen_folder_after_a_restart() {
        let root = temporary_directory();
        let project = folder(&root, "project");
        let file = root.join("granted-folders.json");

        GrantedFolders::load(file.clone())
            .add(text(&project))
            .expect("saved");

        assert_eq!(GrantedFolders::load(file).restorable(), vec![project]);
    }

    #[test]
    fn a_missing_or_damaged_file_grants_nothing() {
        let root = temporary_directory();
        let file = root.join("granted-folders.json");

        assert!(GrantedFolders::load(file.clone()).restorable().is_empty());
        fs::write(&file, "{not json").expect("damaged file");
        assert!(GrantedFolders::load(file).restorable().is_empty());
    }

    #[test]
    fn forgets_a_removed_folder() {
        let root = temporary_directory();
        let kept = folder(&root, "kept");
        let removed = folder(&root, "removed");
        let file = root.join("granted-folders.json");
        let folders = GrantedFolders::load(file.clone());
        folders.add(text(&kept)).expect("saved");
        folders.add(text(&removed)).expect("saved");

        folders.remove(text(&removed)).expect("removed");

        assert_eq!(GrantedFolders::load(file).restorable(), vec![kept]);
    }

    #[test]
    fn does_not_restore_a_folder_that_is_gone_but_keeps_it_for_later() {
        let root = temporary_directory();
        let unmounted = folder(&root, "external-drive-project");
        let file = root.join("granted-folders.json");
        let folders = GrantedFolders::load(file.clone());
        folders.add(text(&unmounted)).expect("saved");
        fs::remove_dir(&unmounted).expect("unmounted");

        assert!(GrantedFolders::load(file.clone()).restorable().is_empty());

        fs::create_dir(&unmounted).expect("mounted again");
        assert_eq!(GrantedFolders::load(file).restorable(), vec![unmounted]);
    }

    #[cfg(unix)]
    #[test]
    fn does_not_follow_a_folder_that_became_a_link_elsewhere() {
        let root = temporary_directory();
        let project = folder(&root, "project");
        let private = folder(&root, "private");
        let file = root.join("granted-folders.json");
        GrantedFolders::load(file.clone())
            .add(text(&project))
            .expect("saved");
        fs::remove_dir(&project).expect("removed");
        std::os::unix::fs::symlink(&private, &project).expect("link");

        assert!(GrantedFolders::load(file).restorable().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_the_file() {
        use std::os::unix::fs::PermissionsExt;

        let root = temporary_directory();
        let file = root.join("granted-folders.json");

        GrantedFolders::load(file.clone())
            .add(text(&folder(&root, "project")))
            .expect("saved");

        let mode = fs::metadata(file).expect("file").permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    // Needs a mock app; see the note in Cargo.toml. On Windows, the desktop
    // end-to-end test covers the restart instead.
    #[cfg(not(windows))]
    #[test]
    fn restoring_grants_the_saved_folders_and_nothing_else() {
        let root = temporary_directory();
        let project = folder(&root, "project");
        let source = folder(&project, "src").join("main.rs");
        fs::write(&source, "fn main() {}\n").expect("source file");
        let unrelated = folder(&root, "unrelated");
        let file = root.join("granted-folders.json");
        GrantedFolders::load(file.clone())
            .add(text(&project))
            .expect("saved");
        // A fresh app, as after a restart, has access to nothing.
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_fs::init())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("mock app");
        assert!(!app.fs_scope().is_allowed(&project));

        restore(&app, &GrantedFolders::load(file));

        assert!(app.fs_scope().is_allowed(&project));
        assert!(app.fs_scope().is_allowed(&source));
        assert!(!app.fs_scope().is_allowed(&unrelated));
    }
}
