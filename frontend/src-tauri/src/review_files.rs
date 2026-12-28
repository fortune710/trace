//! What the server may ask about a local review: list, read and search the
//! private copy of the folder, and nothing outside it. Refusals are short codes,
//! so no message ever says where the folder is.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, SystemTime},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use walkdir::WalkDir;

use crate::{device_protocol::MAX_PATHS, folder_picker::is_safe_relative_path};

pub(crate) const SNAPSHOTS_DIRECTORY: &str = "local-review-snapshots";
const MAX_FILE_BYTES: usize = 256_000;
const MAX_PATH_CHARS: usize = 1024;
const MAX_SEARCH_MATCHES: usize = 100;
const MAX_LINE_CHARS: usize = 2_000;
/// A search reads no more than this, however large the folder.
const MAX_SEARCH_BYTES: usize = 64 * 1024 * 1024;
/// How long a new copy is safe from being cleared.
const NEW_COPY_GRACE: Duration = Duration::from_secs(600);
/// The server's rules, checked against its code by a Python test.
const EXCLUDED_PATHS: &str =
    include_str!("../../../backend/device_bridge/fixtures/excluded_paths.json");

#[derive(Deserialize)]
struct ExcludedRules {
    root_directories: Vec<String>,
    filenames: Vec<String>,
    paths: Vec<String>,
    environment_templates: Vec<String>,
    suffixes: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct PathList {
    paths: Vec<String>,
    truncated: bool,
    skipped: usize,
}

#[derive(Debug, Serialize)]
pub struct SourcePaths {
    paths: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct FileContent {
    content: String,
}

#[derive(Debug, Serialize)]
pub struct SearchMatch {
    path: String,
    line_number: usize,
    line: String,
}

#[derive(Debug, Serialize)]
pub struct SearchResult {
    matches: Vec<SearchMatch>,
    truncated: bool,
    files_truncated: bool,
    skipped_paths: usize,
    skipped_files: usize,
}

fn excluded_rules() -> &'static ExcludedRules {
    static RULES: OnceLock<ExcludedRules> = OnceLock::new();
    RULES.get_or_init(|| {
        serde_json::from_str(EXCLUDED_PATHS).expect("the excluded path rules are valid")
    })
}

/// Unlike the server's own check, names are compared without regard to case:
/// these systems open `.ENV` and `.env` as the same file.
fn is_excluded(path: &str) -> bool {
    let rules = excluded_rules();
    let root = path.split('/').next().unwrap_or_default();
    let name = path.rsplit('/').next().unwrap_or_default().to_lowercase();
    let listed = |list: &[String], value: &str| {
        list.iter()
            .any(|entry| entry.to_lowercase() == value.to_lowercase())
    };

    if rules.root_directories.iter().any(|entry| entry == root) {
        return true;
    }
    if listed(&rules.filenames, &name) || listed(&rules.paths, path) {
        return true;
    }
    if listed(&rules.environment_templates, &name) {
        return false;
    }
    name == ".env"
        || name.starts_with(".env.")
        || rules
            .suffixes
            .iter()
            .any(|suffix| name.ends_with(&suffix.to_lowercase()))
}

fn checked(path: &str) -> Result<&str, &'static str> {
    if is_safe_relative_path(path) {
        Ok(path)
    } else {
        Err("path_invalid")
    }
}

fn under(prefix: Option<&str>, path: &str) -> bool {
    prefix.is_none_or(|prefix| {
        path.strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
    })
}

/// The files in the copy, named as the server names them. Links are neither
/// followed nor listed.
fn files(root: &Path) -> Result<Vec<String>, &'static str> {
    let mut found = Vec::new();
    for entry in WalkDir::new(root).follow_links(false) {
        let entry = entry.map_err(|_| "read_failed")?;
        if !entry.file_type().is_file() {
            continue;
        }
        let Some(parts) = entry.path().strip_prefix(root).ok().and_then(|path| {
            path.components()
                .map(|part| part.as_os_str().to_str())
                .collect::<Option<Vec<_>>>()
        }) else {
            continue;
        };
        let path = parts.join("/");
        if is_safe_relative_path(&path) && path.chars().count() <= MAX_PATH_CHARS {
            found.push(path);
        }
    }
    found.sort_unstable();
    Ok(found)
}

/// Walks down by exact name, so another capitalisation, a link or a junction
/// finds nothing.
fn locate(root: &Path, path: &str) -> Option<PathBuf> {
    let mut current = root.to_path_buf();
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        let entry = fs::read_dir(&current)
            .ok()?
            .filter_map(Result::ok)
            .find(|entry| entry.file_name().to_str() == Some(part))?;
        let kind = entry.file_type().ok()?;
        let expected = if parts.peek().is_some() {
            kind.is_dir()
        } else {
            kind.is_file()
        };
        if !expected {
            return None;
        }
        current = entry.path();
    }
    Some(current)
}

fn read_text(file: &Path) -> Result<String, &'static str> {
    let mut bytes = Vec::new();
    fs::File::open(file)
        .and_then(|file| file.take(MAX_FILE_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|_| "read_failed")?;
    if bytes.len() > MAX_FILE_BYTES {
        return Err("file_too_large");
    }
    if bytes.contains(&0) {
        return Err("file_not_utf8");
    }
    String::from_utf8(bytes).map_err(|_| "file_not_utf8")
}

/// Splits where Python's `splitlines` does, so line numbers agree with the
/// server's.
fn split_lines(text: &str) -> Vec<&str> {
    let mut lines = Vec::new();
    let mut start = 0;
    let mut characters = text.char_indices().peekable();
    while let Some((index, value)) = characters.next() {
        if !matches!(
            value,
            '\n' | '\r'
                | '\u{b}'
                | '\u{c}'
                | '\u{1c}'
                | '\u{1d}'
                | '\u{1e}'
                | '\u{85}'
                | '\u{2028}'
                | '\u{2029}'
        ) {
            continue;
        }
        lines.push(&text[start..index]);
        start = index + value.len_utf8();
        if value == '\r' && characters.next_if(|(_, next)| *next == '\n').is_some() {
            start += 1;
        }
    }
    if start < text.len() {
        lines.push(&text[start..]);
    }
    lines
}

/// Close to Python's `casefold`, so the same lines match.
fn fold(text: &str) -> String {
    text.to_uppercase().to_lowercase().replace('ς', "σ")
}

fn list_paths(
    root: &Path,
    path_prefix: Option<&str>,
    max_results: usize,
) -> Result<PathList, &'static str> {
    let prefix = path_prefix.map(checked).transpose()?;
    let (excluded, allowed): (Vec<_>, Vec<_>) =
        files(root)?.into_iter().partition(|path| is_excluded(path));
    let mut paths: Vec<String> = allowed
        .into_iter()
        .filter(|path| under(prefix, path))
        .collect();
    let limit = max_results.clamp(1, MAX_PATHS as usize);
    let truncated = paths.len() > limit;
    paths.truncate(limit);
    Ok(PathList {
        paths,
        truncated,
        skipped: excluded.len(),
    })
}

/// Every file a review may read. It stays on this computer, so it is not cut.
fn source_paths(root: &Path) -> Result<SourcePaths, &'static str> {
    let mut paths = files(root)?;
    paths.retain(|path| !is_excluded(path));
    Ok(SourcePaths { paths })
}

fn read_file(root: &Path, path: &str) -> Result<FileContent, &'static str> {
    let path = checked(path)?;
    let file = locate(root, path).ok_or("path_not_found")?;
    if is_excluded(path) {
        return Err("path_excluded");
    }
    Ok(FileContent {
        content: read_text(&file)?,
    })
}

fn search(
    root: &Path,
    query: &str,
    path_prefix: Option<&str>,
) -> Result<SearchResult, &'static str> {
    let prefix = path_prefix.map(checked).transpose()?;
    let wanted = fold(query.trim());
    if wanted.is_empty() {
        return Err("query_invalid");
    }
    let (excluded, allowed): (Vec<_>, Vec<_>) =
        files(root)?.into_iter().partition(|path| is_excluded(path));
    let mut result = SearchResult {
        matches: Vec::new(),
        truncated: false,
        files_truncated: false,
        skipped_paths: excluded.len(),
        skipped_files: 0,
    };
    let mut read = 0;

    'files: for path in allowed.into_iter().filter(|path| under(prefix, path)) {
        if read >= MAX_SEARCH_BYTES {
            result.files_truncated = true;
            break;
        }
        let Ok(text) = read_text(&root.join(&path)) else {
            result.skipped_files += 1;
            continue;
        };
        read += text.len();
        for (index, line) in split_lines(&text).into_iter().enumerate() {
            if !fold(line).contains(&wanted) {
                continue;
            }
            result.matches.push(SearchMatch {
                path: path.clone(),
                line_number: index + 1,
                line: line.chars().take(MAX_LINE_CHARS).collect(),
            });
            if result.matches.len() == MAX_SEARCH_MATCHES {
                result.truncated = true;
                break 'files;
            }
        }
    }
    Ok(result)
}

pub(crate) fn is_copy_id(snapshot_id: &str) -> bool {
    !snapshot_id.is_empty()
        && snapshot_id.len() <= 128
        && snapshot_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn copy_directory(app_data: &Path, snapshot_id: &str) -> Result<PathBuf, &'static str> {
    let directory = app_data.join(SNAPSHOTS_DIRECTORY).join(snapshot_id);
    match fs::symlink_metadata(&directory) {
        Ok(metadata) if is_copy_id(snapshot_id) && metadata.is_dir() => Ok(directory),
        _ => Err("snapshot_missing"),
    }
}

#[cfg(unix)]
fn allow_removal(path: &Path, mut permissions: fs::Permissions) {
    use std::os::unix::fs::PermissionsExt;

    permissions.set_mode(permissions.mode() | 0o700);
    let _ = fs::set_permissions(path, permissions);
}

#[cfg(windows)]
fn allow_removal(path: &Path, mut permissions: fs::Permissions) {
    if permissions.readonly() {
        permissions.set_readonly(false);
        let _ = fs::set_permissions(path, permissions);
    }
}

/// Read-only files can stop a delete, so the mark is cleared and it is tried
/// again. Anything still open is cleared at the next launch.
fn delete_copy(directory: &Path) -> bool {
    if !directory.exists() || fs::remove_dir_all(directory).is_ok() {
        return true;
    }
    for entry in WalkDir::new(directory)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
    {
        if entry.file_type().is_symlink() {
            continue;
        }
        if let Ok(metadata) = entry.metadata() {
            allow_removal(entry.path(), metadata.permissions());
        }
    }
    fs::remove_dir_all(directory).is_ok()
}

/// A copy changed after `spare_since` is left: its review may not be saved yet.
fn prune_copies(app_data: &Path, keep: &[String], spare_since: SystemTime) {
    let Ok(entries) = fs::read_dir(app_data.join(SNAPSHOTS_DIRECTORY)) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let kept = entry
            .file_name()
            .to_str()
            .is_some_and(|name| keep.iter().any(|id| id == name));
        let recent = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|modified| modified >= spare_since);
        if !kept && !recent && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            delete_copy(&entry.path());
        }
    }
}

fn app_data(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|_| "read_failed".to_owned())
}

/// File work runs off the main thread, so the window stays responsive.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| "read_failed".to_owned())?
        .map_err(str::to_owned)
}

#[tauri::command]
pub async fn desktop_snapshot_list_paths(
    app: AppHandle,
    snapshot_id: String,
    path_prefix: Option<String>,
    max_results: usize,
) -> Result<PathList, String> {
    let app_data = app_data(&app)?;
    blocking(move || {
        let root = copy_directory(&app_data, &snapshot_id)?;
        list_paths(&root, path_prefix.as_deref(), max_results)
    })
    .await
}

#[tauri::command]
pub async fn desktop_snapshot_source_paths(
    app: AppHandle,
    snapshot_id: String,
) -> Result<SourcePaths, String> {
    let app_data = app_data(&app)?;
    blocking(move || source_paths(&copy_directory(&app_data, &snapshot_id)?)).await
}

#[tauri::command]
pub async fn desktop_snapshot_read_file(
    app: AppHandle,
    snapshot_id: String,
    path: String,
) -> Result<FileContent, String> {
    let app_data = app_data(&app)?;
    blocking(move || read_file(&copy_directory(&app_data, &snapshot_id)?, &path)).await
}

#[tauri::command]
pub async fn desktop_snapshot_search(
    app: AppHandle,
    snapshot_id: String,
    query: String,
    path_prefix: Option<String>,
) -> Result<SearchResult, String> {
    let app_data = app_data(&app)?;
    blocking(move || {
        let root = copy_directory(&app_data, &snapshot_id)?;
        search(&root, &query, path_prefix.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn desktop_snapshot_delete(app: AppHandle, snapshot_id: String) -> Result<(), String> {
    let app_data = app_data(&app)?;
    blocking(move || match copy_directory(&app_data, &snapshot_id) {
        Ok(root) if !delete_copy(&root) => Err("delete_failed"),
        _ => Ok(()),
    })
    .await
}

/// Removes every copy not named in `keep`, such as those left by a review that
/// ended while the app was closed.
#[tauri::command]
pub async fn desktop_snapshot_prune(app: AppHandle, keep: Vec<String>) -> Result<(), String> {
    let app_data = app_data(&app)?;
    blocking(move || {
        let spare_since = SystemTime::now() - NEW_COPY_GRACE;
        prune_copies(&app_data, &keep, spare_since);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        path::{Path, PathBuf},
        time::{Duration, SystemTime},
    };

    use serde::Deserialize;
    use uuid::Uuid;

    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("trace-review-{}", Uuid::new_v4()));
            fs::create_dir_all(&path).expect("folder");
            Self(path)
        }

        fn write(&self, relative: &str, content: &[u8]) -> &Self {
            let path = self.0.join(relative);
            fs::create_dir_all(path.parent().expect("parent")).expect("directories");
            fs::write(path, content).expect("file");
            self
        }

        fn root(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            delete_copy(&self.0);
        }
    }

    #[derive(Deserialize)]
    struct Examples {
        excluded: Vec<String>,
        included: Vec<String>,
    }

    #[derive(Deserialize)]
    struct Fixture {
        examples: Examples,
    }

    fn lines_of(found: &SearchResult) -> Vec<(&str, usize, &str)> {
        found
            .matches
            .iter()
            .map(|hit| (hit.path.as_str(), hit.line_number, hit.line.as_str()))
            .collect()
    }

    #[test]
    fn excludes_what_the_server_excludes() {
        let fixture: Fixture = serde_json::from_str(EXCLUDED_PATHS).expect("fixture");

        for path in fixture.examples.excluded {
            assert!(is_excluded(&path), "{path} should be excluded");
        }
        for path in fixture.examples.included {
            assert!(!is_excluded(&path), "{path} should be included");
        }
    }

    #[test]
    fn refuses_secret_files_in_any_letter_case() {
        for path in [
            ".ENV",
            "app/.Env.Production",
            "CREDENTIALS.JSON",
            "keys/SERVER.PEM",
            "Service-Account.Json",
        ] {
            assert!(is_excluded(path), "{path}");
        }
    }

    #[test]
    fn lists_allowed_files_under_a_prefix_with_counts() {
        let copy = Folder::new();
        copy.write("src/b.ts", b"b")
            .write("src/a.ts", b"a")
            .write("src-old/c.ts", b"c")
            .write("readme.md", b"r")
            .write(".env", b"SECRET=1");

        let all = list_paths(copy.root(), None, 500).expect("list");
        assert_eq!(
            all.paths,
            ["readme.md", "src-old/c.ts", "src/a.ts", "src/b.ts"]
        );
        assert!(!all.truncated);
        assert_eq!(all.skipped, 1);

        let some = list_paths(copy.root(), Some("src"), 1).expect("list");
        assert_eq!(some.paths, ["src/a.ts"]);
        assert!(some.truncated);
    }

    #[test]
    fn names_every_allowed_file_for_the_code_map() {
        let copy = Folder::new();
        for index in 0..600 {
            copy.write(&format!("src/{index:03}.ts"), b"a");
        }
        copy.write(".env", b"SECRET=1");

        let paths = source_paths(copy.root()).expect("paths").paths;

        assert_eq!(paths.len(), 600);
        assert_eq!(paths[0], "src/000.ts");
    }

    #[test]
    fn reads_one_file_by_its_exact_name() {
        let copy = Folder::new();
        copy.write("src/app.ts", "const a = 'é'\n".as_bytes());

        let read = read_file(copy.root(), "src/app.ts").expect("read");

        assert_eq!(read.content, "const a = 'é'\n");
        // These systems would open the file under another capitalisation.
        for path in ["SRC/app.ts", "src/App.ts"] {
            assert_eq!(read_file(copy.root(), path).err(), Some("path_not_found"));
        }
    }

    #[test]
    fn refuses_paths_that_leave_the_copy() {
        let copy = Folder::new();
        copy.write("a.ts", b"a");
        let outside = copy.root().to_string_lossy().into_owned();

        for path in [
            "../a.ts",
            "src/../../a.ts",
            "/etc/passwd",
            "C:/Windows/win.ini",
            "src\\a.ts",
            "./a.ts",
            "a.ts/",
            "",
            outside.as_str(),
        ] {
            assert_eq!(
                read_file(copy.root(), path).err(),
                Some("path_invalid"),
                "{path}"
            );
            if !path.is_empty() {
                assert_eq!(
                    list_paths(copy.root(), Some(path), 10).err(),
                    Some("path_invalid"),
                    "{path}"
                );
            }
        }
    }

    #[test]
    fn says_why_a_file_cannot_be_read() {
        let copy = Folder::new();
        copy.write(".env", b"SECRET=1")
            .write("big.txt", &vec![b'a'; MAX_FILE_BYTES + 1])
            .write("most.txt", &vec![b'a'; MAX_FILE_BYTES])
            .write("image.dat", b"\x89PNG\0\0")
            .write("latin1.txt", b"caf\xe9")
            .write("src/a.ts", b"a");

        let failure = |path| read_file(copy.root(), path).err();
        assert_eq!(failure(".env"), Some("path_excluded"));
        assert_eq!(failure("big.txt"), Some("file_too_large"));
        assert_eq!(failure("most.txt"), None);
        assert_eq!(failure("image.dat"), Some("file_not_utf8"));
        assert_eq!(failure("latin1.txt"), Some("file_not_utf8"));
        assert_eq!(failure("src"), Some("path_not_found"));
        assert_eq!(failure("src/missing.ts"), Some("path_not_found"));
    }

    fn assert_link_is_refused(copy: &Folder) {
        assert_eq!(
            read_file(copy.root(), "linked/secret.txt").err(),
            Some("path_not_found")
        );
        assert!(
            list_paths(copy.root(), None, 10)
                .expect("list")
                .paths
                .is_empty()
        );
        assert!(
            search(copy.root(), "private", None)
                .expect("search")
                .matches
                .is_empty()
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_to_follow_a_link_out_of_the_copy() {
        let outside = Folder::new();
        outside.write("secret.txt", b"private");
        let copy = Folder::new();
        std::os::unix::fs::symlink(outside.root(), copy.root().join("linked")).expect("link");

        assert_link_is_refused(&copy);
    }

    #[cfg(windows)]
    #[test]
    fn refuses_to_follow_a_junction_out_of_the_copy() {
        let outside = Folder::new();
        outside.write("secret.txt", b"private");
        let copy = Folder::new();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(copy.root().join("linked"))
            .arg(outside.root())
            .status()
            .expect("mklink");
        assert!(made.success());

        assert_link_is_refused(&copy);
    }

    #[test]
    fn numbers_lines_the_same_with_any_line_ending() {
        let copy = Folder::new();
        copy.write("unix.ts", b"one\neval(x)\nthree\n")
            .write("windows.ts", b"one\r\neval(x)\r\nthree\r\n")
            .write("old.ts", b"one\reval(x)\rthree")
            .write("odd.ts", "one\u{2028}eval(x)\u{c}three".as_bytes());

        let found = search(copy.root(), "eval(", None).expect("search");

        assert_eq!(
            lines_of(&found),
            [
                ("odd.ts", 2, "eval(x)"),
                ("old.ts", 2, "eval(x)"),
                ("unix.ts", 2, "eval(x)"),
                ("windows.ts", 2, "eval(x)"),
            ]
        );
    }

    #[test]
    fn matches_without_regard_to_letter_case() {
        let copy = Folder::new();
        copy.write("a.txt", "Die Straße\nΟΔΟΣ\n".as_bytes());

        let count = |query| {
            search(copy.root(), query, None)
                .expect("search")
                .matches
                .len()
        };

        assert_eq!(count("STRASSE"), 1);
        assert_eq!(count("straße"), 1);
        assert_eq!(count("οδοσ"), 1);
    }

    #[test]
    fn searches_only_readable_files_and_counts_the_rest() {
        let copy = Folder::new();
        copy.write("src/a.ts", b"token")
            .write("src/big.txt", &vec![b'a'; MAX_FILE_BYTES + 1])
            .write("other/b.ts", b"token")
            .write(".env", b"token");

        let found = search(copy.root(), "token", Some("src")).expect("search");

        assert_eq!(lines_of(&found), [("src/a.ts", 1, "token")]);
        assert_eq!((found.skipped_files, found.skipped_paths), (1, 1));
        assert!(!found.truncated);
        assert!(!found.files_truncated);
    }

    #[test]
    fn stops_at_the_match_limit_and_shortens_long_lines() {
        let copy = Folder::new();
        let long = format!("hit {}\n", "é".repeat(50_000));
        copy.write("long.txt", long.as_bytes())
            .write("many.txt", "hit\n".repeat(150).as_bytes());

        let found = search(copy.root(), "hit", None).expect("search");

        assert_eq!(found.matches.len(), MAX_SEARCH_MATCHES);
        assert!(found.truncated);
        assert_eq!(found.matches[0].line.chars().count(), MAX_LINE_CHARS);
    }

    #[test]
    fn never_reports_where_the_folder_is() {
        let copy = Folder::new();
        copy.write("src/a.ts", b"token");
        let location = copy.root().to_string_lossy().into_owned();

        let replies = [
            serde_json::to_string(&list_paths(copy.root(), None, 10).expect("list")),
            serde_json::to_string(&search(copy.root(), "token", None).expect("search")),
            serde_json::to_string(&read_file(copy.root(), "src/a.ts").expect("read")),
        ];

        for reply in replies {
            assert!(!reply.expect("json").contains(&location));
        }
    }

    #[test]
    fn answers_in_the_shape_the_contract_names() {
        let copy = Folder::new();
        copy.write("a.ts", b"token");

        assert_eq!(
            serde_json::to_value(search(copy.root(), "token", None).expect("search"))
                .expect("json"),
            serde_json::json!({
                "matches": [{"path": "a.ts", "line_number": 1, "line": "token"}],
                "truncated": false,
                "files_truncated": false,
                "skipped_paths": 0,
                "skipped_files": 0,
            })
        );
    }

    #[test]
    fn reads_a_path_longer_than_windows_once_allowed() {
        let copy = Folder::new();
        let deep = format!("{}deep.ts", "a-long-directory-name/".repeat(20));
        copy.write(&deep, b"found");

        assert!(copy.root().join(&deep).as_os_str().len() > 260);
        assert_eq!(
            read_file(copy.root(), &deep).expect("read").content,
            "found"
        );
        assert_eq!(
            list_paths(copy.root(), None, 10).expect("list").paths,
            [deep]
        );
    }

    #[test]
    fn finds_a_copy_only_by_a_plain_id() {
        let app_data = Folder::new();
        app_data.write("local-review-snapshots/abc-123/a.ts", b"a");

        assert!(copy_directory(app_data.root(), "abc-123").is_ok());
        assert_eq!(
            copy_directory(app_data.root(), "gone").err(),
            Some("snapshot_missing")
        );
        for id in ["", "..", "../abc-123", "abc/123"] {
            assert_eq!(
                copy_directory(app_data.root(), id).err(),
                Some("snapshot_missing"),
                "{id}"
            );
        }
    }

    #[test]
    fn deletes_a_copy_that_has_read_only_files() {
        let copy = Folder::new();
        copy.write("src/locked.ts", b"a");
        for path in ["src/locked.ts", "src"] {
            let path = copy.root().join(path);
            let mut permissions = fs::metadata(&path).expect("metadata").permissions();
            permissions.set_readonly(true);
            fs::set_permissions(path, permissions).expect("permissions");
        }

        assert!(delete_copy(copy.root()));
        assert!(!copy.root().exists());
        assert!(delete_copy(copy.root()), "already gone is fine");
    }

    #[test]
    fn clears_copies_that_no_review_is_using() {
        let app_data = Folder::new();
        app_data
            .write("local-review-snapshots/keep/a.ts", b"a")
            .write("local-review-snapshots/old/a.ts", b"a");

        let keep = ["keep".to_owned()];
        let minute = Duration::from_secs(60);

        // A copy made a moment ago may belong to a review being started.
        prune_copies(app_data.root(), &keep, SystemTime::now() - minute);
        assert!(app_data.root().join("local-review-snapshots/old").exists());

        prune_copies(app_data.root(), &keep, SystemTime::now() + minute);
        assert!(app_data.root().join("local-review-snapshots/keep").exists());
        assert!(!app_data.root().join("local-review-snapshots/old").exists());
    }
}
