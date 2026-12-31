#![cfg(any(windows, target_os = "macos", target_os = "linux"))]

use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::{env, fs, process};

use super::{mark, place, settle};

/// A folder of the test's own, which goes away with it.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = env::temp_dir().join(format!("draftyak-disk-{}-{number}", process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn file(&self, name: &str, content: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, content).unwrap();
        path
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_written_file_settles_on_its_disk() {
    let folder = Folder::new();
    let path = folder.file("new.part", "new");
    let file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    settle(&file).unwrap();
}

#[cfg(unix)]
#[test]
fn a_disk_without_the_stronger_call_gets_the_usual_one() {
    use rustix::io::Errno;

    use super::os::or_as_usual;

    for unknown in [Errno::NOTSUP, Errno::NOTTY, Errno::INVAL, Errno::NOSYS] {
        assert!(or_as_usual(Err(unknown), || Ok(())).is_ok());
        let failed = or_as_usual(Err(unknown), || Err(Errno::IO)).unwrap_err();
        assert_eq!(failed.raw_os_error(), Some(Errno::IO.raw_os_error()));
    }
    let twice = || -> Result<(), Errno> { panic!("asked twice") };
    assert!(or_as_usual(Ok(()), twice).is_ok());
    let failed = or_as_usual(Err(Errno::IO), twice).unwrap_err();
    assert_eq!(failed.raw_os_error(), Some(Errno::IO.raw_os_error()));
}

#[test]
fn a_file_gets_a_name_that_is_free() {
    let folder = Folder::new();
    for replace in [false, true] {
        let from = folder.file("new.part", "new");
        let to = folder.0.join(format!("free-{replace}.txt"));
        place(&from, &to, replace).unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"new");
        assert!(!from.exists());
    }
}

#[test]
fn a_name_that_is_taken_needs_leave_to_replace() {
    let folder = Folder::new();
    let from = folder.file("new.part", "new");
    let to = folder.file("taken.txt", "old");
    let refused = place(&from, &to, false).unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::AlreadyExists);
    assert_eq!(fs::read(&to).unwrap(), b"old");
    assert_eq!(fs::read(&from).unwrap(), b"new");

    place(&from, &to, true).unwrap();
    assert_eq!(fs::read(&to).unwrap(), b"new");
    assert!(!from.exists());
}

#[cfg(unix)]
#[test]
fn a_link_is_replaced_and_not_followed() {
    let folder = Folder::new();
    let kept = folder.file("kept.txt", "kept");
    let link = folder.0.join("link.txt");
    std::os::unix::fs::symlink(&kept, &link).unwrap();
    let from = folder.file("new.part", "new");
    let refused = place(&from, &link, false).unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::AlreadyExists);
    place(&from, &link, true).unwrap();
    assert!(fs::symlink_metadata(&link).unwrap().is_file());
    assert_eq!(fs::read(&kept).unwrap(), b"kept");
}

#[cfg(windows)]
#[test]
fn a_file_that_a_scanner_holds_for_a_moment_still_gets_its_name() {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    use std::thread;
    use std::time::Duration;

    let folder = Folder::new();
    let from = folder.file("new.part", "new");
    let held = OpenOptions::new().read(true).share_mode(0).open(&from);
    let held = held.unwrap();
    let scanner = thread::spawn(move || {
        thread::sleep(Duration::from_millis(60));
        drop(held);
    });
    let to = folder.0.join("free.txt");
    place(&from, &to, false).unwrap();
    scanner.join().unwrap();
    assert_eq!(fs::read(&to).unwrap(), b"new");
}

#[test]
fn a_mark_stays_with_the_file_and_not_in_it() {
    let folder = Folder::new();
    let from = folder.file("new.part", "new");
    mark(&from).unwrap();
    let to = folder.0.join("marked.txt");
    place(&from, &to, false).unwrap();
    assert_eq!(fs::read(&to).unwrap(), b"new");
    assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);

    #[cfg(windows)]
    {
        let mut stream = to.into_os_string();
        stream.push(":Zone.Identifier");
        let note = fs::read_to_string(stream).unwrap();
        assert_eq!(note, "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    #[cfg(target_os = "macos")]
    {
        let mut note = [0u8; 256];
        let length = rustix::fs::getxattr(&to, "com.apple.quarantine", &mut note).unwrap();
        assert_ne!(length, 0);
    }
}
