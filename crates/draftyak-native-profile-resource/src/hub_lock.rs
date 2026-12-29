//! Tells from outside whether a hub still uses the data of a profile.

use std::io::{self, ErrorKind};
use std::path::Path;

/// Whether no hub has the data in this folder open. A hub holds SQLite's exclusive lock on
/// `run/hub.lock` for as long as it does, and the system lets go of that lock when the hub ends in
/// any other way.
pub fn hub_is_gone(data_directory: &Path) -> io::Result<bool> {
    match nobody_holds(&data_directory.join("run").join("hub.lock")) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(true),
        answer => answer,
    }
}

/// Opens the file only if nobody else has it open.
#[cfg(windows)]
fn nobody_holds(lock: &Path) -> io::Result<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;

    match std::fs::File::options().read(true).share_mode(0).open(lock) {
        Ok(_) => Ok(true),
        Err(error) if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Takes the lock over the whole file and with it the bytes that SQLite locks, for a moment.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn nobody_holds(lock: &Path) -> io::Result<bool> {
    use rustix::fs::{FlockOperation, Mode, OFlags};
    use rustix::io::Errno;

    let flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
    let file = rustix::fs::open(lock, flags, Mode::empty())?;
    match rustix::fs::fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(true),
        Err(Errno::AGAIN | Errno::ACCESS) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests;
