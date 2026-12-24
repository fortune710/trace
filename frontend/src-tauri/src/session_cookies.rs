use std::{
    fs,
    io::{self, BufReader, Write},
    path::PathBuf,
    sync::{Mutex, MutexGuard, PoisonError},
};

use cookie_store::{CookieStore, RawCookie, serde::json};
use reqwest::{Url, header::HeaderValue};

/// The API's session cookies, saved so the user stays signed in after a restart.
///
/// Rust holds them outside the webview, so page scripts never see them.
pub struct SessionCookies {
    path: PathBuf,
    store: Mutex<CookieStore>,
}

impl SessionCookies {
    /// A missing or damaged file means the user is signed out.
    pub fn load(path: PathBuf) -> Self {
        let store = fs::File::open(&path)
            .ok()
            .and_then(|file| json::load(BufReader::new(file)).ok())
            .unwrap_or_default();

        Self {
            path,
            store: Mutex::new(store),
        }
    }

    fn store(&self) -> MutexGuard<'_, CookieStore> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Replaces the file in one step, readable only by its owner.
    fn save(&self, store: &CookieStore) -> io::Result<()> {
        if let Some(directory) = self.path.parent() {
            fs::create_dir_all(directory)?;
        }

        let temporary = self.path.with_extension("json.tmp");
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

        let mut file = options.open(&temporary)?;
        json::save(store, &mut file).map_err(io::Error::other)?;
        file.flush()?;
        fs::rename(temporary, &self.path)
    }
}

impl reqwest::cookie::CookieStore for SessionCookies {
    fn set_cookies(&self, cookie_headers: &mut dyn Iterator<Item = &HeaderValue>, url: &Url) {
        let cookies = cookie_headers
            .filter_map(|header| header.to_str().ok())
            .filter_map(|header| RawCookie::parse(header.to_owned()).ok());
        let mut store = self.store();
        store.store_response_cookies(cookies, url);

        if let Err(error) = self.save(&store) {
            log::warn!("could not save the session cookies: {}", error.kind());
        }
    }

    fn cookies(&self, url: &Url) -> Option<HeaderValue> {
        let header = self
            .store()
            .get_request_values(url)
            .map(|(name, value)| format!("{name}={value}"))
            .collect::<Vec<_>>()
            .join("; ");

        if header.is_empty() {
            return None;
        }

        HeaderValue::from_str(&header).ok()
    }
}
