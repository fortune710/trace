//! macOS slows apps whose windows cannot be seen ("App Nap"), which would delay
//! the answers a local review waits for. Windows needs no equivalent.

use std::sync::Mutex;

use tauri::State;

/// At most one of something, however often it is asked for.
struct Held<T>(Mutex<Option<T>>);

impl<T> Default for Held<T> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

impl<T> Held<T> {
    fn set(&self, active: bool, begin: impl FnOnce() -> T, end: impl FnOnce(T)) {
        let Ok(mut held) = self.0.lock() else {
            return;
        };
        if !active {
            if let Some(token) = held.take() {
                end(token);
            }
        } else if held.is_none() {
            *held = Some(begin());
        }
    }
}

#[cfg(target_os = "macos")]
mod system {
    use objc2::{rc::Retained, runtime::ProtocolObject};
    use objc2_foundation::{NSActivityOptions, NSObjectProtocol, NSProcessInfo, ns_string};

    pub struct Activity(Retained<ProtocolObject<dyn NSObjectProtocol>>);

    // SAFETY: the token is opaque, is only ever handed back to NSProcessInfo,
    // and NSProcessInfo may be used from any thread.
    unsafe impl Send for Activity {}

    pub fn begin() -> Activity {
        // Still lets the computer go to sleep; a review then pauses and resumes.
        log::info!("asked macOS not to nap the app while a review reads files");
        Activity(
            NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                ns_string!("Reading files for a local review"),
            ),
        )
    }

    pub fn end(activity: Activity) {
        log::info!("macOS may nap the app again");
        // SAFETY: the token came from `beginActivityWithOptions_reason`.
        unsafe { NSProcessInfo::processInfo().endActivity(&activity.0) }
    }
}

#[cfg(not(target_os = "macos"))]
mod system {
    pub struct Activity;

    pub fn begin() -> Activity {
        Activity
    }

    pub fn end(_: Activity) {}
}

#[derive(Default)]
pub struct KeepActive(Held<system::Activity>);

#[tauri::command]
pub fn desktop_keep_active(state: State<'_, KeepActive>, active: bool) {
    state.0.set(active, system::begin, system::end);
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    /// How many were started and ended after making these requests.
    fn after(requests: &[bool]) -> (u32, u32) {
        let held = Held::<()>::default();
        let (started, ended) = (Cell::new(0), Cell::new(0));
        for &active in requests {
            held.set(
                active,
                || started.set(started.get() + 1),
                |()| ended.set(ended.get() + 1),
            );
        }
        (started.get(), ended.get())
    }

    #[test]
    fn holds_one_however_often_it_is_asked() {
        assert_eq!(after(&[true, true, true]), (1, 0));
        assert_eq!(after(&[true, true, false, false]), (1, 1));
    }

    #[test]
    fn stopping_with_none_held_does_nothing() {
        assert_eq!(after(&[false, false]), (0, 0));
    }

    #[test]
    fn starts_again_after_stopping() {
        assert_eq!(after(&[true, false, true, false]), (2, 2));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_accepts_the_request() {
        system::end(system::begin());
    }
}
