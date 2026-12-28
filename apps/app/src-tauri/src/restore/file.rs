//! What can be said of a chosen file before a hub runs.

use std::{
    fs::{self, File, Metadata},
    io::Read,
    path::PathBuf,
};

use draftyak_recovery_capsule::{BackupHeader, HEADER_BYTES, HeaderError};
use zeroize::Zeroizing;

use super::Refusal;

/// A file that begins like a backup and is as long as it says. The hub looks at all of it.
pub struct Backup {
    path: String,
    header: BackupHeader,
}

impl Backup {
    pub fn open(path: PathBuf) -> Result<Self, Refusal> {
        let path = path
            .into_os_string()
            .into_string()
            .map_err(|_| Refusal::OutOfReach)?;
        if !is_local(&path) {
            return Err(Refusal::OutOfReach);
        }
        let found = fs::symlink_metadata(&path).map_err(|_| Refusal::Unreadable)?;
        // Opening a pipe would wait for its other end.
        if !found.is_file() && !found.is_symlink() {
            return Err(Refusal::NotABackup);
        }
        if !has_one_name(&found) || leads_to_a_share(&path)? {
            return Err(Refusal::OutOfReach);
        }
        let (start, length) = read_start(&path).map_err(|_| Refusal::Unreadable)?;
        let header = BackupHeader::read(&start).map_err(|error| match error {
            HeaderError::NotABackup => Refusal::NotABackup,
            HeaderError::Later => Refusal::Newer,
        })?;
        if length != header.file_bytes() {
            return Err(Refusal::NotWhole);
        }
        Ok(Self { path, header })
    }

    pub(super) fn path(&self) -> &str {
        &self.path
    }

    pub(super) fn bytes(&self) -> u64 {
        self.header.file_bytes()
    }

    /// The master key of the hub in this backup, for the right code only.
    pub fn key(&self, code: &[u8; 20]) -> Option<Zeroizing<[u8; 32]>> {
        self.header.master_key(code)
    }
}

fn read_start(path: &str) -> std::io::Result<(Vec<u8>, u64)> {
    let file = File::open(path)?;
    let length = file.metadata()?.len();
    let mut start = Vec::with_capacity(HEADER_BYTES);
    file.take(HEADER_BYTES as u64).read_to_end(&mut start)?;
    Ok((start, length))
}

/// The hub takes a full path in its plainest spelling and nothing on a share
/// (`apps/hub/src/lifecycle/restore-start.ts`).
fn is_local(path: &str) -> bool {
    let plain = |parts: &str, separator: char| {
        let mut parts = parts.split(separator);
        parts.all(|part| !matches!(part, "" | "." | ".."))
    };
    if !cfg!(windows) {
        return path
            .strip_prefix('/')
            .is_some_and(|rest| plain(rest, '/') && !path.contains('\0'));
    }
    let Some((drive, rest)) = path.split_at_checked(3) else {
        return false;
    };
    let letter = drive.as_bytes()[0].is_ascii_alphabetic();
    letter && drive.ends_with(":\\") && plain(rest, '\\') && !rest.contains(['/', ':', '\0'])
}

/// The hub follows no link at the file's own name, and takes no file with a second name.
#[cfg(unix)]
fn has_one_name(found: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    found.is_file() && found.nlink() == 1
}

/// Windows tells the number of names only to unsafe code, so that is left to the hub.
#[cfg(not(unix))]
fn has_one_name(found: &Metadata) -> bool {
    found.is_file()
}

/// A drive letter can stand for a share.
fn leads_to_a_share(path: &str) -> Result<bool, Refusal> {
    if !cfg!(windows) {
        return Ok(false);
    }
    let real = fs::canonicalize(path).map_err(|_| Refusal::Unreadable)?;
    let real = real.to_str().and_then(|real| real.strip_prefix(r"\\?\"));
    Ok(!real.is_some_and(is_local))
}

#[cfg(test)]
mod tests {
    use super::is_local;

    #[cfg(windows)]
    #[test]
    fn only_a_plain_full_path_on_a_drive_is_local() {
        for path in [r"C:\a.dyb", "d:\\B\u{fc}ro\\Meine Mails.dyb", r"C:\a\..b"] {
            assert!(is_local(path), "{path}");
        }
        for path in [
            "",
            "C:",
            r"C:\",
            r"C:a.dyb",
            r"a.dyb",
            r"\a.dyb",
            r"\\server\share\a.dyb",
            r"\\?\C:\a.dyb",
            r"\\.\C:\a.dyb",
            r"C:\a\\b.dyb",
            r"C:\a\..\b.dyb",
            r"C:\.\b.dyb",
            r"C:/a.dyb",
            r"C:\a/b.dyb",
            r"C:\a.dyb:stream",
            "C:\\a\0.dyb",
            "\u{e4}:\\a.dyb",
        ] {
            assert!(!is_local(path), "{path:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn only_a_plain_full_path_is_local() {
        for path in ["/a.dyb", "/media/b/Meine Mails.dyb", "/a/..b", "/a\\b.dyb"] {
            assert!(is_local(path), "{path}");
        }
        for path in [
            "", "/", "a.dyb", "./a.dyb", "//a.dyb", "/a//b", "/a/../b", "/a/", "/a\0",
        ] {
            assert!(!is_local(path), "{path:?}");
        }
    }
}
