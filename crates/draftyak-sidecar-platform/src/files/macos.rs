use std::cell::{Cell, RefCell};
use std::path::PathBuf;

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2::rc::Retained;
use objc2_app_kit::{NSApplication, NSModalResponse, NSModalResponseOK, NSOpenPanel};
use objc2_foundation::{NSArray, NSString};

use super::{Answer, Choice, Question};
use crate::PlatformError;

thread_local! {
    /// The open panel, which only the main thread has.
    static PANEL: RefCell<Option<Retained<NSOpenPanel>>> = const { RefCell::new(None) };
}

// The newer way to name a kind of file needs another framework for this one line.
#[allow(deprecated)]
pub(super) fn choose(
    _owner: isize,
    question: Question,
    answer: Answer,
) -> Result<(), PlatformError> {
    let main = MainThreadMarker::new().ok_or(PlatformError::Unavailable)?;
    let panel = NSOpenPanel::openPanel(main);
    panel.setMessage(Some(&NSString::from_str(question.title)));
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(false);
    panel.setAllowsMultipleSelection(false);
    let kinds = NSArray::from_retained_slice(&[NSString::from_str(question.extension)]);
    panel.setAllowedFileTypes(Some(&kinds));
    let answer = Cell::new(Some(answer));
    let done = RcBlock::new(move |response: NSModalResponse| {
        let panel = PANEL.take();
        if let Some(answer) = answer.take() {
            answer(chosen(response, panel));
        }
    });
    PANEL.set(Some(panel.clone()));
    match NSApplication::sharedApplication(main).keyWindow() {
        Some(window) => panel.beginSheetModalForWindow_completionHandler(&window, &done),
        None => panel.beginWithCompletionHandler(&done),
    }
    Ok(())
}

fn chosen(response: NSModalResponse, panel: Option<Retained<NSOpenPanel>>) -> Choice {
    if response != NSModalResponseOK {
        return Ok(None);
    }
    panel
        .and_then(|panel| panel.URL())
        .and_then(|url| url.path())
        .map(|path| Some(PathBuf::from(path.to_string())))
        .ok_or(PlatformError::Unavailable)
}

#[allow(unsafe_code)]
pub(super) fn close() {
    if let Some(panel) = PANEL.with_borrow(Clone::clone) {
        // SAFETY: the panel belongs to this thread, and the method accepts no sender.
        unsafe { panel.cancel(None) };
    }
}
