//! The system's own dialog for choosing one file. Only one is open at a time.

#[cfg_attr(windows, path = "files/windows.rs")]
#[cfg_attr(target_os = "macos", path = "files/macos.rs")]
#[cfg_attr(target_os = "linux", path = "files/linux.rs")]
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    path = "files/unsupported.rs"
)]
mod os;

use std::path::PathBuf;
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

/// The chosen file, or `None` when the user chose none.
pub type Choice = Result<Option<PathBuf>, PlatformError>;
type Answer = Box<dyn FnOnce(Choice) + Send>;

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
    if OPEN.swap(true, Ordering::AcqRel) {
        return Err(PlatformError::Refused);
    }
    let answer: Answer = Box::new(move |choice| {
        OPEN.store(false, Ordering::Release);
        answer(choice);
    });
    let opened = os::choose(owner, question, answer);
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
