use std::cell::{Cell, RefCell};
use std::path::PathBuf;

use block2::RcBlock;
use objc2::MainThreadMarker;
use objc2::rc::Retained;
use objc2_app_kit::{NSApplication, NSModalResponse, NSModalResponseOK, NSOpenPanel, NSSavePanel};
use objc2_foundation::{NSArray, NSString};

use super::{Answer, Choice, Dialog, NewFile, Question, extension};
use crate::PlatformError;

thread_local! {
    /// The open panel, which only the main thread has. One for opening is a kind of save panel too.
    static PANEL: RefCell<Option<Retained<NSSavePanel>>> = const { RefCell::new(None) };
}

pub(super) fn choose(
    _: Dialog,
    _owner: isize,
    question: Question,
    answer: Answer,
) -> Result<(), PlatformError> {
    let main = MainThreadMarker::new().ok_or(PlatformError::Unavailable)?;
    let panel = NSOpenPanel::openPanel(main);
    panel.setCanChooseFiles(true);
    panel.setCanChooseDirectories(false);
    panel.setAllowsMultipleSelection(false);
    show(
        main,
        panel.into_super(),
        question.title,
        Some(question.extension),
        answer,
    );
    Ok(())
}

pub(super) fn save(
    _: Dialog,
    _owner: isize,
    question: NewFile,
    name: String,
    answer: Answer,
) -> Result<(), PlatformError> {
    let main = MainThreadMarker::new().ok_or(PlatformError::Unavailable)?;
    let panel = NSSavePanel::savePanel(main);
    panel.setNameFieldStringValue(&NSString::from_str(&name));
    panel.setCanCreateDirectories(true);
    panel.setExtensionHidden(false);
    panel.setCanSelectHiddenExtension(false);
    // The app would have to write the tags itself.
    panel.setShowsTagField(false);
    show(main, panel, question.title, extension(&name), answer);
    Ok(())
}

// The newer way to name a kind of file needs another framework for this one line.
#[allow(deprecated)]
fn show(
    main: MainThreadMarker,
    panel: Retained<NSSavePanel>,
    title: &str,
    extension: Option<&str>,
    answer: Answer,
) {
    panel.setMessage(Some(&NSString::from_str(title)));
    if let Some(extension) = extension {
        let kinds = NSArray::from_retained_slice(&[NSString::from_str(extension)]);
        panel.setAllowedFileTypes(Some(&kinds));
    }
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
}

fn chosen(response: NSModalResponse, panel: Option<Retained<NSSavePanel>>) -> Choice {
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
pub(super) fn close(_: Dialog) {
    if let Some(panel) = PANEL.with_borrow(Clone::clone) {
        // SAFETY: the panel belongs to this thread, and the method accepts no sender.
        unsafe { panel.cancel(None) };
    }
}
