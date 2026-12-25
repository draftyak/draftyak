//! Where this profile's hub runs, chosen once and kept in the profile's own folder. The file is
//! exactly one of two lines. Anything else is refused and stays as it is, until the owner lets the
//! app forget its hub.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
};

use serde::Deserialize;

use crate::{hub_host::HUB_MODE_FIXED, shell::Mode};

const FILE: &str = "hub-mode.json";
const DRAFT: &str = "hub-mode.json.new";
const VERSION: u64 = 1;
const MAX_BYTES: u64 = 256;

/// Fixed codes: none of them carries a path, the file's content or a message of the system.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChoiceRefusal {
    /// A later DraftYak wrote the file.
    Newer,
    Damaged,
    /// The other choice is stored already. Only forgetting the hub makes room for a new one.
    AlreadyChosen,
    Unavailable,
}

impl ChoiceRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Newer => "HUB_MODE_NEWER",
            Self::Damaged => "HUB_MODE_DAMAGED",
            Self::AlreadyChosen => "HUB_MODE_ALREADY_CHOSEN",
            Self::Unavailable => "HUB_MODE_UNAVAILABLE",
        }
    }
}

impl From<io::Error> for ChoiceRefusal {
    fn from(_: io::Error) -> Self {
        Self::Unavailable
    }
}

pub struct Choice {
    folder: PathBuf,
    one: Mutex<()>,
}

impl Choice {
    /// `folder` is the profile's own folder, which this app holds for as long as it runs.
    pub fn in_folder(folder: &Path) -> Self {
        Self {
            folder: folder.to_owned(),
            one: Mutex::new(()),
        }
    }

    pub fn read(&self) -> Result<Option<Mode>, ChoiceRefusal> {
        let _one = self.one();
        self.stored()
    }

    /// Saves the first choice. The same one again changes nothing, and the other one is refused.
    pub fn save(&self, mode: Mode) -> Result<(), ChoiceRefusal> {
        let _one = self.one();
        match self.stored()? {
            Some(stored) if stored == mode => return Ok(()),
            Some(_) => return Err(ChoiceRefusal::AlreadyChosen),
            None => {}
        }
        let draft = self.folder.join(DRAFT);
        // A draft that an interrupted save left behind was never a choice.
        remove(&draft)?;
        let mut file = private_file(&draft)?;
        let written = file
            .write_all(line(mode).as_bytes())
            .and_then(|()| file.sync_all());
        drop(file);
        if let Err(error) = written.and_then(|()| fs::rename(&draft, self.folder.join(FILE))) {
            let _ = remove(&draft);
            return Err(error.into());
        }
        flush_folder(&self.folder)?;
        if self.stored()? != Some(mode) {
            return Err(ChoiceRefusal::Unavailable);
        }
        Ok(())
    }

    /// Part of forgetting the hub, and the only way past a file that can't be read.
    pub fn forget(&self) -> Result<(), ChoiceRefusal> {
        let _one = self.one();
        remove(&self.folder.join(DRAFT))?;
        remove(&self.folder.join(FILE))?;
        flush_folder(&self.folder)?;
        Ok(())
    }

    fn stored(&self) -> Result<Option<Mode>, ChoiceRefusal> {
        let path = self.folder.join(FILE);
        let found = match fs::symlink_metadata(&path) {
            Ok(found) => found,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        if !found.file_type().is_file() || found.len() > MAX_BYTES {
            return Err(ChoiceRefusal::Damaged);
        }
        let mut content = Vec::new();
        File::open(&path)?
            .take(MAX_BYTES + 1)
            .read_to_end(&mut content)?;
        parse(&content).map(Some)
    }

    fn one(&self) -> MutexGuard<'_, ()> {
        self.one.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn line(mode: Mode) -> &'static str {
    match mode {
        Mode::Hub => "{\"v\":1,\"mode\":\"hub\"}\n",
        Mode::Connect => "{\"v\":1,\"mode\":\"connect\"}\n",
    }
}

#[derive(Deserialize)]
struct Versioned {
    v: u64,
}

fn parse(content: &[u8]) -> Result<Mode, ChoiceRefusal> {
    let known = [Mode::Hub, Mode::Connect]
        .into_iter()
        .find(|mode| line(*mode).as_bytes() == content);
    known.ok_or_else(|| match serde_json::from_slice::<Versioned>(content) {
        Ok(Versioned { v }) if v > VERSION && content.starts_with(b"{") => ChoiceRefusal::Newer,
        _ => ChoiceRefusal::Damaged,
    })
}

fn private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// Removes the entry itself, also when it is a link. A missing one is fine.
fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

// Windows can't flush a folder. There the file system's journal keeps the rename.
fn flush_folder(folder: &Path) -> io::Result<()> {
    if cfg!(unix) {
        File::open(folder)?.sync_all()?;
    }
    Ok(())
}

/// Saves what the owner chose, then starts it. When the start fails, the choice stays and the next
/// start of the app tries again. A new choice that the running app can't change to isn't kept.
pub fn select(
    choice: &Choice,
    mode: Mode,
    start: impl FnOnce(Mode) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let first = choice.read().map_err(ChoiceRefusal::code)?.is_none();
    choice.save(mode).map_err(ChoiceRefusal::code)?;
    let started = start(mode);
    if first && started == Err(HUB_MODE_FIXED) {
        choice.forget().map_err(ChoiceRefusal::code)?;
    }
    started
}

/// Starts what was chosen at an earlier run. Without a choice nothing starts, and the page asks.
pub fn resume(
    choice: &Choice,
    start: impl FnOnce(Mode) -> Result<(), &'static str>,
) -> Result<Option<Mode>, &'static str> {
    let stored = choice.read().map_err(ChoiceRefusal::code)?;
    if let Some(mode) = stored {
        start(mode)?;
    }
    Ok(stored)
}

#[cfg(test)]
mod tests;
