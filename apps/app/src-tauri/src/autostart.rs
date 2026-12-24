//! Starting DraftYak with the user's session, one entry per profile. The first time a hub runs here it
//! is turned on once. From then on only the user turns it on or off: an entry switched off in the
//! system's own settings stays off. Every entry belongs to this user alone.

pub mod entry;
pub mod file;
pub mod launch;
#[cfg(feature = "desktop")]
pub(crate) mod native;
#[cfg(windows)]
pub mod registry;

use std::fs::{self, DirBuilder, File};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

/// What the system has for this profile.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Entry {
    Missing,
    On,
    /// Switched off in the system's own settings.
    Off,
    /// On, but for a program or arguments of an earlier place.
    Outdated,
}

pub const AUTOSTART_UNAVAILABLE: &str = "AUTOSTART_UNAVAILABLE";

/// The system's list of what starts with this user's session.
pub trait Registrar: Send + Sync {
    fn entry(&self) -> Result<Entry, &'static str>;
    /// Writes the entry, and leaves alone whether the system's settings switched it off.
    fn write(&self) -> Result<(), &'static str>;
    /// Takes back an earlier switching off in the system's settings.
    fn allow(&self) -> Result<(), &'static str>;
    /// Removes the entry with everything the system noted about it.
    fn remove(&self) -> Result<(), &'static str>;
}

/// Why this process must not touch the entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Blocked {
    /// Windows: an administrator's process may write to another user's settings.
    Elevated,
    /// macOS runs a freshly downloaded app from a temporary place until the user moves it.
    Translocated,
    /// The program's path can't be written into an entry.
    Path,
    /// A debug build must not take over the installed app's entry.
    Development,
}

impl Blocked {
    pub fn code(self) -> &'static str {
        match self {
            Self::Elevated => "AUTOSTART_ELEVATED",
            Self::Translocated => "AUTOSTART_TRANSLOCATED",
            Self::Path => "AUTOSTART_PATH_UNUSABLE",
            Self::Development => "AUTOSTART_DEVELOPMENT_BUILD",
        }
    }

    fn text(self) -> &'static str {
        match self {
            Self::Elevated => "Start at sign-in: not while running as administrator",
            Self::Translocated => "Start at sign-in: move DraftYak to Applications first",
            Self::Path => "Start at sign-in: not possible from this folder",
            Self::Development => "Start at sign-in: not for a development build",
        }
    }
}

/// The tray's item.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Shown {
    pub text: &'static str,
    pub on: bool,
    pub enabled: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Plan {
    Nothing,
    /// Someone set it up before, so the default no longer applies.
    Note,
    TurnOn,
    Refresh,
}

fn plan(entry: Entry, chosen: bool, hub_here: bool) -> Plan {
    match entry {
        Entry::Outdated => Plan::Refresh,
        _ if chosen || !hub_here => Plan::Nothing,
        Entry::Missing => Plan::TurnOn,
        Entry::On | Entry::Off => Plan::Note,
    }
}

pub struct Autostart {
    registrar: Result<Box<dyn Registrar>, Blocked>,
    /// An empty file in the profile's folder: the default was applied, or the user chose.
    chosen: PathBuf,
    one: Mutex<()>,
}

impl Autostart {
    pub fn new(registrar: Result<Box<dyn Registrar>, Blocked>, chosen: PathBuf) -> Self {
        Self {
            registrar,
            chosen,
            one: Mutex::new(()),
        }
    }

    /// Runs at each start and when a hub is set up here: turns the entry on the first time a hub
    /// runs here, and updates an entry that points to an earlier place.
    pub fn started(&self, hub_here: bool) -> Result<(), &'static str> {
        let _one = self.one();
        let Ok(registrar) = &self.registrar else {
            return Ok(());
        };
        // An unreadable folder counts as chosen: guessing could undo the user's choice.
        let chosen = self.chosen.try_exists().unwrap_or(true);
        match plan(registrar.entry()?, chosen, hub_here) {
            Plan::Nothing => Ok(()),
            Plan::Note => self.note(),
            // The note comes first. If only it is written, the entry stays off and the user can turn
            // it on; the other way round a later start would undo the user's choice.
            Plan::TurnOn => {
                self.note()?;
                registrar.write()
            }
            Plan::Refresh => registrar.write(),
        }
    }

    /// The user's own choice.
    pub fn choose(&self, on: bool) -> Result<(), &'static str> {
        let _one = self.one();
        let registrar = self.registrar.as_ref().map_err(|blocked| blocked.code())?;
        self.note()?;
        if on {
            registrar.write()?;
            registrar.allow()
        } else {
            registrar.remove()
        }
    }

    pub fn shown(&self) -> Shown {
        match &self.registrar {
            Err(blocked) => Shown {
                text: blocked.text(),
                on: false,
                enabled: false,
            },
            Ok(registrar) => {
                let entry = registrar.entry();
                Shown {
                    text: "Start DraftYak when I sign in",
                    on: matches!(entry, Ok(Entry::On | Entry::Outdated)),
                    enabled: entry.is_ok(),
                }
            }
        }
    }

    fn one(&self) -> MutexGuard<'_, ()> {
        self.one.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn note(&self) -> Result<(), &'static str> {
        // The user can choose before a hub has run here and made the profile's folder.
        let folder = self.chosen.parent().ok_or(AUTOSTART_UNAVAILABLE)?;
        private_folder(folder).map_err(unavailable)?;
        match File::create_new(&self.chosen).and_then(|file| file.sync_all()) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            Err(_) => Err(AUTOSTART_UNAVAILABLE),
        }
    }
}

fn unavailable(_: io::Error) -> &'static str {
    AUTOSTART_UNAVAILABLE
}

fn missing_is_done(result: io::Result<()>) -> Result<(), &'static str> {
    match result {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(AUTOSTART_UNAVAILABLE),
        _ => Ok(()),
    }
}

/// The hub refuses to run in a folder that others can open.
fn private_folder(path: &Path) -> io::Result<()> {
    let mut folder = DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
    folder.recursive(true).create(path)
}

/// Replaces a small file in one step, so a crash leaves the old one or the new one.
pub(crate) fn replace(path: &Path, content: &str) -> io::Result<()> {
    let folder = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(folder)?;
    let draft = path.with_extension("draftyak-new");
    fs::write(&draft, content)?;
    fs::rename(&draft, path)
}

#[cfg(test)]
pub(crate) mod tests;
