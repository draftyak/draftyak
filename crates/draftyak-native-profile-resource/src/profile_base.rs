//! The folder that a user's profiles lie in, for a program that runs without the app's framework.

use std::path::PathBuf;

/// The folder in which the app's framework looks for the current user's profiles.
pub fn profile_base() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        crate::native_profile_admission::local_app_data()
    }
    #[cfg(target_os = "macos")]
    {
        Some(home()?.join("Library/Application Support"))
    }
    #[cfg(target_os = "linux")]
    {
        let chosen = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        match chosen.filter(|folder| folder.is_absolute()) {
            Some(folder) => Some(folder),
            None => Some(home()?.join(".local/share")),
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn home() -> Option<PathBuf> {
    std::env::home_dir().filter(|home| !home.as_os_str().is_empty())
}
