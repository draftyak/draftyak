//! The last steps of a new file in a folder of the user's own.

#[cfg_attr(windows, path = "disk/windows.rs")]
#[cfg_attr(any(target_os = "macos", target_os = "linux"), path = "disk/unix.rs")]
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    path = "disk/unsupported.rs"
)]
mod os;

use std::fs::File;
use std::io;
use std::path::Path;

/// Returns once all that was written to this file is on its disk, as far as that disk can promise.
pub fn settle(file: &File) -> io::Result<()> {
    os::settle(file)
}

/// Gives a finished file its final name in the same folder, in one step. A file that has the name
/// already goes away only if `replace` says so, and is an [`io::ErrorKind::AlreadyExists`] error
/// otherwise.
pub fn place(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    os::place(from, to, replace)
}

/// Notes on a file that it came from the internet, so that the system asks before it runs it. Linux
/// keeps no such note. A disk that can't is an error.
pub fn mark(path: &Path) -> io::Result<()> {
    os::mark(path)
}

#[cfg(test)]
mod tests;
