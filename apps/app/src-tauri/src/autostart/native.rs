//! This profile's entry on this system.

use tauri::{AppHandle, Manager, Runtime};

use super::entry::Target;
use super::{Autostart, Blocked, Registrar};
use crate::profile::ProfileChoice;

pub(crate) fn for_profile<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
) -> tauri::Result<Autostart> {
    let chosen = app.path().app_config_dir()?.join("autostart-chosen");
    Ok(Autostart::new(registrar(app, choice), chosen))
}

fn registrar<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
) -> Result<Box<dyn Registrar>, Blocked> {
    if cfg!(debug_assertions) {
        return Err(Blocked::Development);
    }
    let target = Target {
        identifier: choice.application_identifier(),
        application: ProfileChoice::Default.application_identifier(),
        program: std::env::current_exe().map_err(|_| Blocked::Path)?,
        profile: match choice {
            ProfileChoice::Default => None,
            ProfileChoice::Named(name) => Some(name.as_str().to_owned()),
        },
    };
    system(app, target)
}

#[cfg(windows)]
fn system<R: Runtime>(_app: &AppHandle<R>, target: Target) -> Result<Box<dyn Registrar>, Blocked> {
    use super::entry::run_value;
    use super::registry::RunValue;

    if draftyak_sidecar_platform::process::is_elevated() {
        return Err(Blocked::Elevated);
    }
    let command = run_value(&target)?;
    Ok(Box::new(RunValue::new(target.identifier, command)))
}

#[cfg(target_os = "macos")]
fn system<R: Runtime>(app: &AppHandle<R>, target: Target) -> Result<Box<dyn Registrar>, Blocked> {
    use super::entry::{launch_agent, launch_agent_is_off};
    use super::file::EntryFile;

    let agents = app.path().home_dir().map_err(|_| Blocked::Path)?;
    let path = agents
        .join("Library/LaunchAgents")
        .join(format!("{}.plist", target.identifier));
    let content = launch_agent(&target)?;
    Ok(Box::new(EntryFile::new(path, content, launch_agent_is_off)))
}

#[cfg(target_os = "linux")]
fn system<R: Runtime>(app: &AppHandle<R>, target: Target) -> Result<Box<dyn Registrar>, Blocked> {
    use super::entry::{desktop_entry, desktop_entry_is_off};
    use super::file::EntryFile;

    let config = app.path().config_dir().map_err(|_| Blocked::Path)?;
    let path = config
        .join("autostart")
        .join(format!("{}.desktop", target.identifier));
    let content = desktop_entry(&target)?;
    Ok(Box::new(EntryFile::new(
        path,
        content,
        desktop_entry_is_off,
    )))
}
