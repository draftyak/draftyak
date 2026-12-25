use std::ffi::OsString;
use std::os::unix::ffi::OsStringExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

use dbus::arg::{PropMap, Variant};

use super::{Answer, Choice, NewFile, Question, extension};
use crate::{PlatformError, portal};

const CHOOSER: &str = "org.freedesktop.portal.FileChooser";
/// The portal's number for a filter that is a file name pattern.
const PATTERN: u32 = 0;

static CLOSED: AtomicBool = AtomicBool::new(false);

pub(super) fn choose(
    _owner: isize,
    question: Question,
    answer: Answer,
) -> Result<(), PlatformError> {
    on_its_own_thread("open-file", answer, move || {
        let options = kinds(question.kind, Some(question.extension));
        ask("OpenFile", question.title, options)
    })
}

pub(super) fn save(
    _owner: isize,
    question: NewFile,
    name: String,
    answer: Answer,
) -> Result<(), PlatformError> {
    on_its_own_thread("save-file", answer, move || {
        let mut options = kinds(question.kind, extension(&name));
        options.insert("current_name".into(), Variant(Box::new(name)));
        ask("SaveFile", question.title, options)
    })
}

fn on_its_own_thread(
    name: &str,
    answer: Answer,
    ask: impl FnOnce() -> Choice + Send + 'static,
) -> Result<(), PlatformError> {
    CLOSED.store(false, Ordering::Release);
    thread::Builder::new()
        .name(name.into())
        .spawn(move || answer(ask()))
        .map(drop)
        .map_err(|_| PlatformError::Unavailable)
}

/// The one kind of file on offer. Without an extension every file is.
fn kinds(kind: &str, extension: Option<&str>) -> PropMap {
    let mut options = PropMap::new();
    if let Some(extension) = extension {
        let patterns = vec![(PATTERN, format!("*.{extension}"))];
        let filters = vec![(kind.to_owned(), patterns)];
        options.insert("filters".into(), Variant(Box::new(filters)));
    }
    options
}

fn ask(method: &str, title: &str, options: PropMap) -> Choice {
    let wanted = || !CLOSED.load(Ordering::Acquire);
    match portal::ask(CHOOSER, method, title, options, wanted) {
        Ok(chosen) => chosen
            .and_then(|address| path_of(&address))
            .map(Some)
            .ok_or(PlatformError::Unavailable),
        Err(PlatformError::Refused) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn close() {
    CLOSED.store(true, Ordering::Release);
}

/// The file behind a `file:` address, which writes every unusual byte as a percent sign and two
/// digits.
fn path_of(address: &str) -> Option<PathBuf> {
    let path = address
        .strip_prefix("file://")
        .filter(|path| path.starts_with('/'))?;
    let mut bytes = Vec::with_capacity(path.len());
    let mut rest = path.bytes();
    while let Some(byte) = rest.next() {
        let byte = if byte == b'%' {
            (digit(rest.next())? << 4) | digit(rest.next())?
        } else {
            byte
        };
        if byte == 0 {
            return None;
        }
        bytes.push(byte);
    }
    Some(PathBuf::from(OsString::from_vec(bytes)))
}

fn digit(byte: Option<u8>) -> Option<u8> {
    char::from(byte?)
        .to_digit(16)
        .and_then(|digit| u8::try_from(digit).ok())
}

#[cfg(test)]
mod tests {
    use std::os::unix::ffi::OsStrExt;

    use super::path_of;

    #[test]
    fn a_file_address_becomes_its_path() {
        let path = path_of("file:///home/test/My%20client%20%C3%A9%ff.json").unwrap();
        assert_eq!(
            path.as_os_str().as_bytes(),
            b"/home/test/My client \xc3\xa9\xff.json"
        );
        for other in [
            "",
            "/home/test/client.json",
            "file://",
            "file://host/client.json",
            "https:///client.json",
            "file:///client%2",
            "file:///client%zz.json",
            "file:///client%00.json",
        ] {
            assert_eq!(path_of(other), None, "{other}");
        }
    }
}
