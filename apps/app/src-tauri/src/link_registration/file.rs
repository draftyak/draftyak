//! Linux: a desktop entry in this user's own folder. The desktop offers it for the links beside the
//! entries of other programs, and which one opens them stays the user's choice.

use std::{
    fs::{self, File},
    io::{self, Read},
    path::PathBuf,
};

use super::{DESKTOP_MARK, Found, Place};
use crate::autostart::replace;

const LONGEST_FILE: u64 = 64 * 1024;

pub struct EntryFile {
    path: PathBuf,
    content: String,
}

impl EntryFile {
    pub fn new(path: PathBuf, content: String) -> Self {
        Self { path, content }
    }
}

impl Place for EntryFile {
    fn found(&self) -> io::Result<Found> {
        let file = match File::open(&self.path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Found::Nobody),
            file => file?,
        };
        let mut found = Vec::new();
        file.take(LONGEST_FILE).read_to_end(&mut found)?;
        let found = String::from_utf8_lossy(&found);
        Ok(if found == self.content {
            Found::Current
        } else if found.lines().any(|line| line == DESKTOP_MARK) {
            Found::Outdated
        } else {
            Found::Foreign
        })
    }

    fn write(&self) -> io::Result<()> {
        replace(&self.path, &self.content)
    }

    fn remove(&self) -> io::Result<()> {
        fs::remove_file(&self.path)
    }
}
