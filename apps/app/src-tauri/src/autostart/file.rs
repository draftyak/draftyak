//! An entry that is a file of its own: a LaunchAgent on macOS, an XDG autostart entry on Linux.

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::PathBuf;

use super::{Entry, Registrar, missing_is_done, replace, unavailable};

const LONGEST_FILE: u64 = 64 * 1024;

pub struct EntryFile {
    path: PathBuf,
    content: String,
    is_off: fn(&str) -> bool,
}

impl EntryFile {
    pub fn new(path: PathBuf, content: String, is_off: fn(&str) -> bool) -> Self {
        Self {
            path,
            content,
            is_off,
        }
    }
}

impl Registrar for EntryFile {
    fn entry(&self) -> Result<Entry, &'static str> {
        let file = match File::open(&self.path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Entry::Missing),
            file => file.map_err(unavailable)?,
        };
        let mut found = Vec::new();
        file.take(LONGEST_FILE)
            .read_to_end(&mut found)
            .map_err(unavailable)?;
        let found = String::from_utf8_lossy(&found);
        Ok(if (self.is_off)(&found) {
            Entry::Off
        } else if found == self.content {
            Entry::On
        } else {
            Entry::Outdated
        })
    }

    fn write(&self) -> Result<(), &'static str> {
        replace(&self.path, &self.content).map_err(unavailable)
    }

    /// Writing the file again already switched it back on.
    fn allow(&self) -> Result<(), &'static str> {
        Ok(())
    }

    fn remove(&self) -> Result<(), &'static str> {
        missing_is_done(fs::remove_file(&self.path))
    }
}
