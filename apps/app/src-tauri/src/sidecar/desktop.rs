//! Finds the hub that is installed with the app.

use std::path::Path;

use tauri::{AppHandle, Manager, Runtime};

use crate::hub_child::HubLaunch;
use crate::native_profile;

/// The command that runs the bundled hub on the profile this app holds.
pub(crate) fn launch<R: Runtime>(app: &AppHandle<R>) -> Result<HubLaunch, &'static str> {
    let data = native_profile::desktop::data_directory(app).ok_or("SIDECAR_PROFILE_UNAVAILABLE")?;
    launch_in(app, &data)
}

/// The same hub on another data folder inside that profile.
pub(crate) fn launch_in<R: Runtime>(
    app: &AppHandle<R>,
    data: &Path,
) -> Result<HubLaunch, &'static str> {
    const FILES_UNAVAILABLE: &str = "SIDECAR_FILES_UNAVAILABLE";
    let resources = app.path().resource_dir().map_err(|_| FILES_UNAVAILABLE)?;
    HubLaunch::bundled(&resources, data, std::env::vars_os()).map_err(|_| FILES_UNAVAILABLE)
}
