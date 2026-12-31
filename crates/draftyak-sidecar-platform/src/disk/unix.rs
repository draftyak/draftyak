use std::fs::{self, File};
use std::io::{self, ErrorKind};
use std::path::Path;

use rustix::fs::{CWD, RenameFlags, renameat_with};
use rustix::io::Errno;

pub(super) fn place(from: &Path, to: &Path, replace: bool) -> io::Result<()> {
    if replace {
        fs::rename(from, to)?;
    } else {
        match renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE) {
            // Not every disk knows this call. Such a one gets a last look instead.
            Err(Errno::INVAL | Errno::NOSYS | Errno::NOTSUP) => rename_to_missing(from, to)?,
            renamed => renamed?,
        }
    }
    // The name is on the disk once its folder is, which some disks can't promise.
    if let Some(folder) = to.parent() {
        let _ = File::open(folder).and_then(|folder| folder.sync_all());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn settle(file: &File) -> io::Result<()> {
    file.sync_all()
}

#[cfg(target_os = "macos")]
pub(super) fn settle(file: &File) -> io::Result<()> {
    or_as_usual(rustix::fs::fcntl_fullfsync(file), || {
        rustix::fs::fsync(file)
    })
}

/// macOS can also empty the disk's own cache, which a drive in the network doesn't know. Such a one
/// gets the usual call, and only its answer counts then.
#[cfg(any(target_os = "macos", test))]
pub(super) fn or_as_usual(
    whole: Result<(), Errno>,
    usual: impl FnOnce() -> Result<(), Errno>,
) -> io::Result<()> {
    match whole {
        Err(Errno::INVAL | Errno::NOSYS | Errno::NOTSUP | Errno::NOTTY) => usual(),
        done => done,
    }
    .map_err(io::Error::from)
}

fn rename_to_missing(from: &Path, to: &Path) -> io::Result<()> {
    match fs::symlink_metadata(to) {
        Err(error) if error.kind() == ErrorKind::NotFound => fs::rename(from, to),
        Err(error) => Err(error),
        Ok(_) => Err(ErrorKind::AlreadyExists.into()),
    }
}

#[cfg(target_os = "linux")]
pub(super) fn mark(_: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
pub(super) fn mark(path: &Path) -> io::Result<()> {
    use objc2::rc::autoreleasepool;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSDictionary, NSString, NSURL, NSURLQuarantinePropertiesKey};

    let path = path.to_str().ok_or(ErrorKind::InvalidFilename)?;
    autoreleasepool(|_| {
        let file = NSURL::fileURLWithPath(&NSString::from_str(path));
        let key = NSString::from_str("LSQuarantineType");
        let attachment = NSString::from_str("LSQuarantineTypeEmailAttachment");
        // The system adds the app's name and the time.
        let note = NSDictionary::from_slices(&[&*key], &[&*attachment]);
        let note: &AnyObject = &note;
        // SAFETY: the key is a constant of the framework, and its value is a dictionary of texts.
        unsafe { file.setResourceValue_forKey_error(Some(note), NSURLQuarantinePropertiesKey) }
            .map_err(|_| ErrorKind::Unsupported.into())
    })
}
