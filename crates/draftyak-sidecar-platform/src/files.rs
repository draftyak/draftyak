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
use std::sync::atomic::{AtomicU64, Ordering};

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

/// Stands for one dialog, whether it is still open or not.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Dialog(u64);

/// The open dialog's number, or 0.
static OPEN: AtomicU64 = AtomicU64::new(0);
/// The number of the dialog that nobody wants any more, or 0.
static CLOSED: AtomicU64 = AtomicU64::new(0);

impl Dialog {
    fn is_open(self) -> bool {
        OPEN.load(Ordering::Acquire) == self.0
    }

    /// Whether nobody has closed it. Two systems open their dialogs a while after they were asked
    /// to, and look at this first.
    #[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
    fn is_wanted(self) -> bool {
        CLOSED.load(Ordering::Acquire) != self.0
    }
}

/// Opens the dialog and returns at once. `answer` is called once, on a thread of the system's
/// choice. While a dialog is open, another one is [`PlatformError::Refused`] and `answer` isn't
/// called. On Windows `owner` is the handle of the window that waits for the dialog. On macOS this
/// has to be called on the main thread, and the dialog belongs to the window in front.
pub fn choose(
    owner: isize,
    question: Question,
    answer: impl FnOnce(Choice) + Send + 'static,
) -> Result<Dialog, PlatformError> {
    one(answer, |dialog, answer| {
        os::choose(dialog, owner, question, answer)
    })
}

/// Opens the dialog for a new file under the same terms as [`choose`], with `name` to begin with. A
/// name that no file could have is [`PlatformError::Refused`]. The dialog itself asks the user
/// before it answers with a file that exists, and it creates nothing.
pub fn save(
    owner: isize,
    question: NewFile,
    name: String,
    answer: impl FnOnce(Choice) + Send + 'static,
) -> Result<Dialog, PlatformError> {
    let foreign = |ch: char| ch.is_control() || matches!(ch, '/' | '\\');
    if name.is_empty() || name.len() > NAME_BYTES || name.contains(foreign) {
        return Err(PlatformError::Refused);
    }
    one(answer, |dialog, answer| {
        os::save(dialog, owner, question, name, answer)
    })
}

fn one(
    answer: impl FnOnce(Choice) + Send + 'static,
    show: impl FnOnce(Dialog, Answer) -> Result<(), PlatformError>,
) -> Result<Dialog, PlatformError> {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let dialog = Dialog(LAST.fetch_add(1, Ordering::Relaxed) + 1);
    if OPEN
        .compare_exchange(0, dialog.0, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err(PlatformError::Refused);
    }
    let answer: Answer = Box::new(move |choice| {
        OPEN.store(0, Ordering::Release);
        answer(choice);
    });
    if let Err(error) = show(dialog, answer) {
        OPEN.store(0, Ordering::Release);
        return Err(error);
    }
    Ok(dialog)
}

/// Closes this dialog as if the user had chosen nothing. Once it is over this does nothing, also
/// while another one is open. It has to be called on the main thread on macOS.
pub fn close(dialog: Dialog) {
    if dialog.is_open() {
        CLOSED.store(dialog.0, Ordering::Release);
        os::close(dialog);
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
pub(crate) mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

    use super::{Answer, Dialog, NewFile, close, extension, one, save};
    use crate::PlatformError;

    /// The open dialog is one for the whole process, so these tests take turns.
    pub(crate) fn turn() -> MutexGuard<'static, ()> {
        static TURN: Mutex<()> = Mutex::new(());
        TURN.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Opens nothing, and leaves the answer to the test.
    fn show(
        shown: &mut Option<Answer>,
    ) -> impl FnOnce(Dialog, Answer) -> Result<(), PlatformError> {
        |_, answer| {
            *shown = Some(answer);
            Ok(())
        }
    }

    #[test]
    fn one_dialog_is_open_at_a_time() {
        let _turn = turn();
        let answers = Arc::new(Mutex::new(Vec::new()));
        let answered = |number: u32| {
            let answers = answers.clone();
            move |choice| answers.lock().unwrap().push((number, choice))
        };
        let mut shown = None;
        one(answered(1), show(&mut shown)).unwrap();
        let never = |_, _: Answer| panic!("a second dialog opened");
        assert_eq!(one(answered(2), never), Err(PlatformError::Refused));

        let chosen = Ok(Some(PathBuf::from("chosen")));
        shown.take().unwrap()(chosen.clone());
        assert_eq!(*answers.lock().unwrap(), [(1, chosen)]);

        // A dialog that the system doesn't show is not open either.
        let broken = |_, _: Answer| Err(PlatformError::Unavailable);
        assert_eq!(one(answered(3), broken), Err(PlatformError::Unavailable));
        one(answered(4), show(&mut shown)).unwrap();
        shown.take().unwrap()(Ok(None));
        assert_eq!(answers.lock().unwrap()[1..], [(4, Ok(None))]);
    }

    #[test]
    fn a_dialog_is_closed_by_its_own_number_only() {
        let _turn = turn();
        let mut shown = None;
        let first = one(drop, show(&mut shown)).unwrap();
        shown.take().unwrap()(Ok(None));
        let second = one(drop, show(&mut shown)).unwrap();
        assert_ne!(first, second);
        close(first);
        assert!(second.is_open() && second.is_wanted());
        close(second);
        assert!(!second.is_wanted());
        shown.take().unwrap()(Ok(None));
        assert!(!second.is_open());
    }

    #[test]
    fn a_name_that_no_file_could_have_opens_no_dialog() {
        let question = NewFile {
            title: "Save the file",
            kind: "File",
        };
        let long = "a".repeat(256);
        for name in ["", "a/b.txt", "a\\b.txt", "a\0.txt", "a\n.txt", &long] {
            let never = |_| panic!("a dialog answered");
            let refused = save(0, question, name.to_owned(), never);
            assert_eq!(refused, Err(PlatformError::Refused), "{name:?}");
        }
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
