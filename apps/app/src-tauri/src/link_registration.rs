//! Lets this user's `draftyak://` links reach this installation. Whoever makes such a link can open
//! the first step of a pairing with it and nothing more. Nothing here writes for the whole computer,
//! and an entry of another program stays as it is.
//!
//! On macOS the bundle's Info.plist names the links, so there is nothing to write.

pub mod file;
#[cfg(feature = "desktop")]
pub mod native;
#[cfg(windows)]
pub mod registry;

use std::{io, path::Path};

use crate::autostart::entry::exec_argument;

/// The same in every profile: the installed app's own identifier.
pub const OWNER: &str = "com.draftyak.client";
const DESKTOP_MARK: &str = "X-DraftYak-Owner=com.draftyak.client";
/// Windows documents no length for a link's command. It gets the one that a Run value has.
const LONGEST_COMMAND: usize = 260;

/// Why the links stay with whoever has them.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refused {
    /// Another program opens them.
    Foreign,
    /// Windows: an administrator's process may write to another user's settings.
    Elevated,
    /// A build folder isn't an installation.
    Development,
    /// The program's path can't be written into an entry.
    Path,
    Unavailable,
}

impl Refused {
    pub fn code(self) -> &'static str {
        match self {
            Self::Foreign => "LINKS_OTHER_PROGRAM",
            Self::Elevated => "LINKS_ELEVATED",
            Self::Development => "LINKS_DEVELOPMENT_BUILD",
            Self::Path => "LINKS_PATH_UNUSABLE",
            Self::Unavailable => "LINKS_UNAVAILABLE",
        }
    }
}

impl From<io::Error> for Refused {
    fn from(_: io::Error) -> Self {
        Self::Unavailable
    }
}

/// Who opens the links now.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Found {
    Nobody,
    /// This installation.
    Current,
    /// DraftYak at an earlier place, or an entry that was only begun.
    Outdated,
    Foreign,
}

/// This user's entry for the links.
pub trait Place {
    fn found(&self) -> io::Result<Found>;
    fn write(&self) -> io::Result<()>;
    fn remove(&self) -> io::Result<()>;
}

/// Writes the entry where it is missing or points to an earlier place of DraftYak.
pub fn register(place: &impl Place) -> Result<(), Refused> {
    match place.found()? {
        Found::Current => Ok(()),
        Found::Nobody | Found::Outdated => Ok(place.write()?),
        Found::Foreign => Err(Refused::Foreign),
    }
}

/// Removes DraftYak's entry, and only that.
pub fn unregister(place: &impl Place) -> Result<(), Refused> {
    match place.found()? {
        Found::Nobody | Found::Foreign => Ok(()),
        Found::Current | Found::Outdated => Ok(place.remove()?),
    }
}

/// Windows: the command for one link. The shell puts the link in the place of `%1` and knows more
/// such signs, so a path that holds a percent sign can't be written.
pub fn windows_command(program: &Path) -> Result<String, Refused> {
    let path = program.to_str().ok_or(Refused::Path)?;
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    let on_a_drive = path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && path[1..].starts_with(r":\");
    let unusable = |c: char| c.is_control() || matches!(c, '"' | '%');
    let command = format!("\"{path}\" \"%1\"");
    if !on_a_drive || path.contains(unusable) || command.encode_utf16().count() > LONGEST_COMMAND {
        return Err(Refused::Path);
    }
    Ok(command)
}

/// Linux: a desktop entry that isn't in any menu.
pub fn desktop_entry(program: &Path) -> Result<String, Refused> {
    let path = program.to_str().ok_or(Refused::Path)?;
    // An AppImage runs from a folder that is gone when it ends.
    if !path.starts_with('/') || path.contains(char::is_control) || path.contains("/.mount_") {
        return Err(Refused::Path);
    }
    Ok(format!(
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName=DraftYak\nNoDisplay=true\n\
         Exec={} %u\nTerminal=false\nMimeType=x-scheme-handler/draftyak;\n{DESKTOP_MARK}\n",
        exec_argument(path)
    ))
}

#[cfg(test)]
mod tests;
