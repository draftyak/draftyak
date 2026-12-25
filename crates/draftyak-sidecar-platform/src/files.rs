//! The system's own dialogs for choosing one file: one to open, or a new one to write. Only one
//! dialog is open at a time.

#[cfg_attr(windows, path = "files/windows.rs")]
#[cfg_attr(target_os = "macos", path = "files/macos.rs")]
#[cfg_attr(target_os = "linux", path = "files/linux.rs")]
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    path = "files/unsupported.rs"
)]
mod os;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::PlatformError;

/// What the dialog says, in the app's own words.
#[derive(Clone, Copy, Debug)]
pub struct Question {
    pub title: &'static str,
    /// The one kind of file on offer, in words and as a file name extension.
    pub kind: &'static str,
    pub extension: &'static str,
}

/// What the dialog for a new file says. The extension on offer is the suggested name's.
#[derive(Clone, Copy, Debug)]
pub struct NewFile {
    pub title: &'static str,
    pub kind: &'static str,
}

/// The chosen file, or `None` when the user chose none.
pub type Choice = Result<Option<PathBuf>, PlatformError>;
type Answer = Box<dyn FnOnce(Choice) + Send>;

/// No system takes a longer name.
const NAME_BYTES: usize = 255;

static OPEN: AtomicBool = AtomicBool::new(false);

/// Opens the dialog and returns at once. `answer` is called once, on a thread of the system's
/// choice. While a dialog is open, another one is [`PlatformError::Refused`] and `answer` isn't
/// called. On Windows `owner` is the handle of the window that waits for the dialog. On macOS this
/// has to be called on the main thread, and the dialog belongs to the window in front.
pub fn choose(
    owner: isize,
    question: Question,
    answer: impl FnOnce(Choice) + Send + 'static,
) -> Result<(), PlatformError> {
    one(answer, |answer| os::choose(owner, question, answer))
}

/// Opens the dialog for a new file under the same terms as [`choose`], with `name` to begin with. A
/// name that no file could have is [`PlatformError::Refused`]. The dialog itself asks the user
/// before it answers with a file that exists, and it creates nothing.
pub fn save(
    owner: isize,
    question: NewFile,
    name: String,
    answer: impl FnOnce(Choice) + Send + 'static,
) -> Result<(), PlatformError> {
    let foreign = |ch: char| ch.is_control() || matches!(ch, '/' | '\\');
    if name.is_empty() || name.len() > NAME_BYTES || name.contains(foreign) {
        return Err(PlatformError::Refused);
    }
    one(answer, |answer| os::save(owner, question, name, answer))
}

fn one(
    answer: impl FnOnce(Choice) + Send + 'static,
    show: impl FnOnce(Answer) -> Result<(), PlatformError>,
) -> Result<(), PlatformError> {
    if OPEN.swap(true, Ordering::AcqRel) {
        return Err(PlatformError::Refused);
    }
    let answer: Answer = Box::new(move |choice| {
        OPEN.store(false, Ordering::Release);
        answer(choice);
    });
    let opened = show(answer);
    if opened.is_err() {
        OPEN.store(false, Ordering::Release);
    }
    opened
}

/// Closes an open dialog as if the user had chosen nothing. It has to be called on the main thread
/// on macOS. Without an open dialog it does nothing.
pub fn close() {
    if OPEN.load(Ordering::Acquire) {
        os::close();
    }
}

/// The kind of file that a name stands for. The systems take it as a part of a pattern, in which
/// other signs have a meaning.
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    allow(dead_code)
)]
fn extension(name: &str) -> Option<&str> {
    Path::new(name)
        .extension()?
        .to_str()
        .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use super::{Answer, NewFile, extension, one, save};
    use crate::PlatformError;

    #[test]
    fn one_dialog_is_open_at_a_time() {
        let answers = Arc::new(Mutex::new(Vec::new()));
        let answered = |number: u32| {
            let answers = answers.clone();
            move |choice| answers.lock().unwrap().push((number, choice))
        };
        let mut shown: Option<Answer> = None;
        let mut show = |answer| {
            shown = Some(answer);
            Ok(())
        };
        assert_eq!(one(answered(1), &mut show), Ok(()));
        let never = |_: Answer| panic!("a second dialog opened");
        assert_eq!(one(answered(2), never), Err(PlatformError::Refused));

        let chosen = Ok(Some(PathBuf::from("chosen")));
        shown.take().unwrap()(chosen.clone());
        assert_eq!(*answers.lock().unwrap(), [(1, chosen)]);

        // A dialog that the system doesn't show is not open either.
        let broken = |_: Answer| Err(PlatformError::Unavailable);
        assert_eq!(one(answered(3), broken), Err(PlatformError::Unavailable));
        let mut show = |answer| {
            shown = Some(answer);
            Ok(())
        };
        assert_eq!(one(answered(4), &mut show), Ok(()));
        shown.take().unwrap()(Ok(None));
        assert_eq!(answers.lock().unwrap()[1..], [(4, Ok(None))]);
    }

    #[test]
    fn a_name_that_no_file_could_have_opens_no_dialog() {
        let question = NewFile {
            title: "Save the file",
            kind: "File",
        };
        for name in ["", "a/b.txt", "a\\b.txt", "a\0.txt", "a\n.txt"] {
            let never = |_| panic!("a dialog answered");
            let refused = save(0, question, name.to_owned(), never);
            assert_eq!(refused, Err(PlatformError::Refused), "{name:?}");
        }
        let long = save(0, question, "a".repeat(256), |_| {
            panic!("a dialog answered")
        });
        assert_eq!(long, Err(PlatformError::Refused));
    }

    #[test]
    fn only_a_plain_extension_becomes_a_pattern() {
        assert_eq!(extension("report.pdf"), Some("pdf"));
        assert_eq!(extension("archive.tar.gz"), Some("gz"));
        for name in ["report", ".pdf", "report.", "report.p*", "a.b;*", "a.é"] {
            assert_eq!(extension(name), None, "{name}");
        }
    }
}
