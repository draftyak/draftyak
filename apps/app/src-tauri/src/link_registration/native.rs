//! This installation's entry on this system.

use super::Refused;
use crate::{profile::ProfileChoice, tray::native::log};

/// For the start of the app, once it holds its profile. Works beside the caller and logs a fixed
/// code when the links stay with whoever has them. Links belong to the default profile.
pub fn register(choice: &ProfileChoice) {
    if *choice != ProfileChoice::Default {
        return;
    }
    let work = || {
        if let Err(refused) = system::register() {
            log(refused.code());
        }
    };
    if std::thread::Builder::new()
        .name("links".into())
        .spawn(work)
        .is_err()
    {
        log(Refused::Unavailable.code());
    }
}

/// For the uninstaller: removes this user's entry if it is DraftYak's.
pub fn remove() -> Result<(), &'static str> {
    system::remove().map_err(Refused::code)
}

/// Cargo keeps its lock beside every program that it builds.
#[cfg(not(target_os = "macos"))]
fn is_installed(program: &std::path::Path) -> bool {
    !cfg!(debug_assertions)
        && program
            .parent()
            .is_some_and(|folder| !folder.join(".cargo-lock").exists())
}

#[cfg(windows)]
mod system {
    use draftyak_sidecar_platform::process::is_elevated;

    use super::{Refused, is_installed};
    use crate::link_registration::{self as links, registry::ClassKey, windows_command};

    pub fn register() -> Result<(), Refused> {
        let program = std::env::current_exe()?;
        if !is_installed(&program) {
            return Err(Refused::Development);
        }
        if is_elevated() {
            return Err(Refused::Elevated);
        }
        links::register(&ClassKey::new(windows_command(&program)?))
    }

    pub fn remove() -> Result<(), Refused> {
        // Without a usable path the mark alone tells whose key it is.
        let command = windows_command(&std::env::current_exe()?).unwrap_or_default();
        links::unregister(&ClassKey::new(command))
    }
}

#[cfg(target_os = "linux")]
mod system {
    use std::{
        path::{Path, PathBuf},
        process::{Command, Stdio},
    };

    use super::{Refused, is_installed};
    use crate::link_registration::{self as links, OWNER, desktop_entry, file::EntryFile};

    fn folder() -> Result<PathBuf, Refused> {
        let absolute = |name: &str| {
            std::env::var_os(name)
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
        };
        absolute("XDG_DATA_HOME")
            .or_else(|| Some(absolute("HOME")?.join(".local/share")))
            .map(|data| data.join("applications"))
            .ok_or(Refused::Unavailable)
    }

    fn entry(folder: &Path, content: String) -> EntryFile {
        EntryFile::new(folder.join(format!("{OWNER}.links.desktop")), content)
    }

    /// Desktops look a link's program up in a list that this brings up to date. Where the tool is
    /// missing, the desktop reads the folder itself or the links stay without effect.
    fn update(folder: &Path) {
        let _ = Command::new("update-desktop-database")
            .arg(folder)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    pub fn register() -> Result<(), Refused> {
        let program = std::env::current_exe()?;
        if !is_installed(&program) {
            return Err(Refused::Development);
        }
        let folder = folder()?;
        links::register(&entry(&folder, desktop_entry(&program)?))?;
        update(&folder);
        Ok(())
    }

    pub fn remove() -> Result<(), Refused> {
        let folder = folder()?;
        links::unregister(&entry(&folder, String::new()))?;
        update(&folder);
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod system {
    use super::Refused;

    pub fn register() -> Result<(), Refused> {
        Ok(())
    }

    pub fn remove() -> Result<(), Refused> {
        Ok(())
    }
}
