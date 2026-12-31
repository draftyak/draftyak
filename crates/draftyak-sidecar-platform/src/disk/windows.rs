use std::fs::{self, File};
use std::io::{self, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::thread;
use std::time::Duration;

use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION};
use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};

/// How long to wait, in milliseconds, for a scanner that has just opened the new file.
const PAUSES: [u64; 4] = [20, 80, 200, 500];

pub(super) fn settle(file: &File) -> io::Result<()> {
    file.sync_all()
}

pub(super) fn place(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    let mut pauses = PAUSES.into_iter();
    loop {
        let placed = if replace {
            fs::rename(from, to)
        } else {
            rename_to_new(from, to)
        };
        match placed {
            Err(error) if is_busy(&error) => match pauses.next() {
                Some(pause) => thread::sleep(Duration::from_millis(pause)),
                None => return Err(error),
            },
            done => return done,
        }
    }
}

fn is_busy(error: &io::Error) -> bool {
    let code = error
        .raw_os_error()
        .and_then(|code| u32::try_from(code).ok());
    matches!(code, Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION))
}

/// The standard library's call replaces a file that has the name already.
#[allow(unsafe_code)]
fn rename_to_new(from: &Path, to: &Path) -> io::Result<()> {
    let [from, to] =
        [from, to].map(|path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() });
    // SAFETY: both texts end with a zero and outlive the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// The note is a second stream of the file, as browsers write it, and moves with it.
pub(super) fn mark(path: &Path) -> io::Result<()> {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    let mut note = File::create_new(stream)?;
    note.write_all(b"[ZoneTransfer]\r\nZoneId=3\r\n")?;
    note.sync_all()
}
