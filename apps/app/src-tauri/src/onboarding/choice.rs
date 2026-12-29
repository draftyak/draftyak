//! Where this profile's hub runs, kept in the profile's own folder. The file is exactly one of two
//! lines. Anything else is refused and stays as it is, until its owner lets it go.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
};

use serde::Deserialize;

use crate::{forget::Mark, hub_host::HUB_MODE_FIXED, shell::Mode};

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
    Unavailable,
}

impl ChoiceRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Newer => "HUB_MODE_NEWER",
            Self::Damaged => "HUB_MODE_DAMAGED",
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

    /// Part of forgetting the hub.
    pub fn forget(&self) -> Result<(), ChoiceRefusal> {
        let _one = self.one();
        self.clear()
    }

    /// The way past a damaged file. One that this or a newer DraftYak can read stays.
    pub fn drop_damaged(&self) -> Result<(), ChoiceRefusal> {
        let _one = self.one();
        match self.stored() {
            Err(ChoiceRefusal::Damaged) => self.clear(),
            readable => readable.map(drop),
        }
    }

    fn clear(&self) -> Result<(), ChoiceRefusal> {
        remove(&self.folder.join(DRAFT))?;
        remove(&self.folder.join(FILE))?;
        flush_folder(&self.folder)?;
        Ok(())
    }

    /// Writes `mode` beside the file, which stays as it is.
    fn draft(&self, mode: Mode) -> Result<(), ChoiceRefusal> {
        let draft = self.folder.join(DRAFT);
        // A draft that an interrupted save left behind was never a choice.
        remove(&draft)?;
        let mut file = private_file(&draft)?;
        let written = file
            .write_all(line(mode).as_bytes())
            .and_then(|()| file.sync_all());
        drop(file);
        if written.is_err() {
            self.drop_draft();
        }
        Ok(written?)
    }

    fn keep_draft(&self, mode: Mode) -> Result<(), ChoiceRefusal> {
        if let Err(error) = super::rename(&self.folder.join(DRAFT), &self.folder.join(FILE)) {
            self.drop_draft();
            return Err(error.into());
        }
        flush_folder(&self.folder)?;
        if self.stored()? != Some(mode) {
            return Err(ChoiceRefusal::Unavailable);
        }
        Ok(())
    }

    /// One that stays behind does no harm.
    fn drop_draft(&self) {
        let _ = remove(&self.folder.join(DRAFT));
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

/// Saves what the owner chose and starts it. A first choice is kept before anything starts, and it
/// stays when the start fails, so that the next start of the app tries again. Only the host knows
/// whether a hub runs or knows this computer. So another choice takes the place of the first one
/// once the host has taken it, and a choice that the host can't change to isn't kept. If the file
/// can't be replaced then, the new choice counts until the app ends, and after that only if it led to
/// a pairing: the host goes by that one.
pub fn select(
    choice: &Choice,
    mode: Mode,
    start: impl FnOnce(Mode) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let _one = choice.one();
    let stored = choice.stored().map_err(ChoiceRefusal::code)?;
    if stored == Some(mode) {
        return start(mode);
    }
    choice.draft(mode).map_err(ChoiceRefusal::code)?;
    if stored.is_none() {
        choice.keep_draft(mode).map_err(ChoiceRefusal::code)?;
    }
    let started = start(mode);
    match (stored, started) {
        (None, Err(HUB_MODE_FIXED)) => choice.clear().map_err(ChoiceRefusal::code)?,
        (None, _) => {}
        (Some(_), Ok(())) => choice.keep_draft(mode).map_err(ChoiceRefusal::code)?,
        (Some(_), Err(_)) => choice.drop_draft(),
    }
    started
}

/// Starts what was chosen at an earlier run. Without a choice nothing starts, and the page asks.
/// But forgetting a hub deletes the choice before its own last step. While that step is missing, the
/// keys are opened as for a hub on another computer, so that the app says what is left to do.
pub fn resume(
    choice: &Choice,
    start: impl FnOnce(Mode) -> Result<(), &'static str>,
) -> Result<Option<Mode>, &'static str> {
    let stored = choice.read().map_err(ChoiceRefusal::code)?;
    let unfinished = || Mark::in_folder(&choice.folder).stands() != Ok(false);
    if let Some(mode) = stored.or_else(|| unfinished().then_some(Mode::Connect)) {
        start(mode)?;
    }
    Ok(stored)
}

#[cfg(test)]
mod tests;
