//! A random name for this installation, so the server knows which computer
//! holds the folder behind a local review.

use std::{fs, path::Path};

use tauri::{AppHandle, Manager};
use uuid::Uuid;

const FILE_NAME: &str = "device-id";

fn read_or_create(directory: &Path) -> Result<String, String> {
    let file = directory.join(FILE_NAME);
    if let Some(existing) = fs::read_to_string(&file)
        .ok()
        .and_then(|value| Uuid::parse_str(value.trim()).ok())
    {
        return Ok(existing.to_string());
    }
    let created = Uuid::new_v4().to_string();
    fs::create_dir_all(directory)
        .and_then(|()| fs::write(&file, &created))
        .map_err(|_| "This computer's device ID could not be saved".to_owned())?;
    Ok(created)
}

pub(crate) fn device_id(app: &AppHandle) -> Result<String, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "The app data folder is unavailable".to_owned())?;
    read_or_create(&directory)
}

#[tauri::command]
pub fn desktop_device_id(app: AppHandle) -> Result<String, String> {
    device_id(&app)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use uuid::Uuid;

    use super::{FILE_NAME, read_or_create};

    #[test]
    fn keeps_one_id_and_replaces_a_damaged_one() {
        let directory = std::env::temp_dir().join(format!("trace-device-id-{}", Uuid::new_v4()));

        let first = read_or_create(&directory).expect("created");
        assert!(Uuid::parse_str(&first).is_ok());
        assert_eq!(read_or_create(&directory).expect("read"), first);

        fs::write(directory.join(FILE_NAME), "not an id").expect("damage");
        let second = read_or_create(&directory).expect("recreated");
        assert_ne!(second, first);
        assert!(Uuid::parse_str(&second).is_ok());
        fs::remove_dir_all(directory).expect("cleanup");
    }
}
