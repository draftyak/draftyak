//! The file on the user's disk. It is written under a name of its own beside the one that the user
//! chose, and gets that one once it is whole.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

#[cfg(feature = "desktop")]
use draftyak_sidecar_platform::disk::settle;

use super::{Around, EXTENSION, Refusal};

/// How many unfinished files a folder may have, such as from power cuts, before it gets no more.
const NAMES: u32 = 100;
/// How long to wait, in milliseconds, between tries to remove a file that a scanner still reads.
const PAUSES: [u64; 4] = [0, 50, 200, 500];

/// Where the parts of a backup are written.
pub trait Output: Write {
    /// Returns once all that was written is on the disk.
    fn settle(&mut self) -> io::Result<()>;
}

#[cfg(not(feature = "desktop"))]
fn settle(file: &File) -> io::Result<()> {
    file.sync_all()
}

impl Output for File {
    fn settle(&mut self) -> io::Result<()> {
        settle(self)
    }
}

/// A new file. On macOS and Linux nobody but its owner can ever read it, and on Windows nobody can
/// before it is closed.
pub fn private_file(path: &Path) -> io::Result<Box<dyn Output>> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::share_mode(&mut options, 0);
    Ok(Box::new(options.open(path)?))
}

/// A backup without its name yet. It goes away with this value, unless it got the name.
pub(super) struct Draft {
    output: Option<Box<dyn Output>>,
    path: PathBuf,
    target: PathBuf,
    kept: bool,
}

impl Draft {
    pub(super) fn beside(around: &dyn Around, chosen: &Path) -> Result<Self, Refusal> {
        let (Some(folder), Some(name)) = (chosen.parent(), chosen.file_name()) else {
            return Err(Refusal::NotWritable);
        };
        if !chosen.is_absolute() {
            return Err(Refusal::NotWritable);
        }
        // A link on the way there can't lead elsewhere later. Some disks can't say where it leads.
        let folder = fs::canonicalize(folder).unwrap_or_else(|_| folder.to_owned());
        let mut target = folder.join(name);
        // Not every system's dialog adds the ending, and one for restoring looks for it. A name can
        // have other dots, as in a date.
        let ending = target.extension().unwrap_or_default();
        if !ending.eq_ignore_ascii_case(EXTENSION) {
            target.as_mut_os_string().push(format!(".{EXTENSION}"));
        }
        // A link counts as well, wherever it leads.
        match fs::symlink_metadata(&target) {
            Ok(_) => return Err(Refusal::NameTaken),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(refusal(&error)),
        }
        for number in 1..=NAMES {
            let path = folder.join(format!("draftyak-unfinished-{number}.part"));
            match around.create(&path) {
                Ok(output) => {
                    return Ok(Self {
                        output: Some(output),
                        path,
                        target,
                        kept: false,
                    });
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(refusal(&error)),
            }
        }
        Err(Refusal::NotWritable)
    }

    pub(super) fn write(&mut self, bytes: &[u8]) -> Result<(), Refusal> {
        let output = self.output.as_mut().ok_or(Refusal::NotWritable)?;
        output.write_all(bytes).map_err(|error| refusal(&error))
    }

    /// Gives the file the name that the user chose, once all of its `length` bytes are on the disk.
    pub(super) fn keep(mut self, around: &dyn Around, length: u64) -> Result<(), Refusal> {
        self.settle(length)
            .and_then(|()| around.place(&self.path, &self.target))
            .map_err(|error| refusal(&error))?;
        self.kept = true;
        Ok(())
    }

    fn settle(&mut self, length: u64) -> io::Result<()> {
        if let Some(mut output) = self.output.take() {
            output.settle()?;
        }
        let found = fs::symlink_metadata(&self.path)?;
        if found.is_file() && found.len() == length {
            Ok(())
        } else {
            Err(ErrorKind::InvalidData.into())
        }
    }
}

impl Drop for Draft {
    fn drop(&mut self) {
        // Windows keeps the name of an open file.
        self.output = None;
        if self.kept {
            return;
        }
        for pause in PAUSES {
            thread::sleep(Duration::from_millis(pause));
            match fs::remove_file(&self.path) {
                Err(error) if error.kind() != ErrorKind::NotFound => {}
                _ => return,
            }
        }
    }
}

/// What the disk's answer means for the user. Nothing of the system's own text goes further.
fn refusal(error: &io::Error) -> Refusal {
    match error.kind() {
        ErrorKind::AlreadyExists => Refusal::NameTaken,
        ErrorKind::FileTooLarge | ErrorKind::QuotaExceeded | ErrorKind::StorageFull => {
            Refusal::NoSpace
        }
        _ => Refusal::NotWritable,
    }
}

#[cfg(test)]
mod tests {
    use super::{ErrorKind, Refusal, refusal};

    #[test]
    fn an_error_of_the_disk_becomes_one_of_three_reasons() {
        for (kind, reason) in [
            (ErrorKind::StorageFull, Refusal::NoSpace),
            (ErrorKind::QuotaExceeded, Refusal::NoSpace),
            (ErrorKind::FileTooLarge, Refusal::NoSpace),
            (ErrorKind::AlreadyExists, Refusal::NameTaken),
            (ErrorKind::PermissionDenied, Refusal::NotWritable),
            (ErrorKind::ReadOnlyFilesystem, Refusal::NotWritable),
            (ErrorKind::NotFound, Refusal::NotWritable),
        ] {
            assert_eq!(refusal(&kind.into()), reason, "{kind:?}");
        }
    }
}
