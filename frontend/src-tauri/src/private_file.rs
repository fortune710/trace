use std::{
    ffi::OsString,
    fs,
    io::{self, Write},
    path::Path,
};

/// Replaces a file in one step, readable only by its owner.
pub fn write(path: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(directory) = path.parent() {
        fs::create_dir_all(directory)?;
    }

    let mut temporary = OsString::from(path);
    temporary.push(".tmp");
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

    let mut file = options.open(&temporary)?;
    file.write_all(contents)?;
    file.flush()?;
    fs::rename(temporary, path)
}
