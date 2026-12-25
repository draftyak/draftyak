use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;
use std::ptr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
use std::time::Duration;

use windows_sys::Win32::Foundation::{HWND, LPARAM};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::Controls::Dialogs::{
    CommDlgExtendedError, GetOpenFileNameW, GetSaveFileNameW, OFN_DONTADDTORECENT, OFN_EXPLORER,
    OFN_FILEMUSTEXIST, OFN_HIDEREADONLY, OFN_NOCHANGEDIR, OFN_NODEREFERENCELINKS,
    OFN_NOREADONLYRETURN, OFN_NOTESTFILECREATE, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST,
    OPEN_FILENAME_FLAGS, OPENFILENAMEW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumThreadWindows, IsWindowVisible, PostMessageW, WM_CLOSE,
};
use windows_sys::core::BOOL;

use super::{Answer, Choice, NewFile, Question, extension};
use crate::PlatformError;
use crate::apartment::Apartment;

/// The longest path that Windows knows, with its end.
const PATH_UNITS: usize = 32_768;
const CLOSE_ATTEMPTS: usize = 20;
const CLOSE_PAUSE: Duration = Duration::from_millis(100);

/// The thread that shows the dialog, or 0.
static DIALOG: AtomicU32 = AtomicU32::new(0);

struct Shown;

impl Drop for Shown {
    fn drop(&mut self) {
        DIALOG.store(0, Ordering::Release);
    }
}

/// What the dialogs for opening and for saving differ in.
struct Dialog<'a> {
    call: unsafe extern "system" fn(*mut OPENFILENAMEW) -> BOOL,
    flags: OPEN_FILENAME_FLAGS,
    title: &'static str,
    kind: &'static str,
    /// Without one, files of every kind are on offer.
    extension: Option<&'a str>,
    name: &'a str,
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

pub(super) fn choose(
    owner: isize,
    question: Question,
    answer: Answer,
) -> Result<(), PlatformError> {
    on_its_own_thread("open-file", answer, move || {
        let dialog = Dialog {
            call: GetOpenFileNameW,
            flags: OFN_FILEMUSTEXIST,
            title: question.title,
            kind: question.kind,
            extension: Some(question.extension),
            name: "",
        };
        ask(owner, &dialog)
    })
}

pub(super) fn save(
    owner: isize,
    question: NewFile,
    name: String,
    answer: Answer,
) -> Result<(), PlatformError> {
    on_its_own_thread("save-file", answer, move || {
        let dialog = Dialog {
            call: GetSaveFileNameW,
            // Whether the folder takes the file shows when it is written, so the dialog doesn't try
            // it out with a file of its own. A shortcut stands for itself, not for its target.
            flags: OFN_OVERWRITEPROMPT
                | OFN_NOTESTFILECREATE
                | OFN_NOREADONLYRETURN
                | OFN_NODEREFERENCELINKS,
            title: question.title,
            kind: question.kind,
            extension: extension(&name),
            name: &name,
        };
        ask(owner, &dialog)
    })
}

/// The call returns with the user's choice, so it gets a thread of its own.
fn on_its_own_thread(
    name: &str,
    answer: Answer,
    ask: impl FnOnce() -> Choice + Send + 'static,
) -> Result<(), PlatformError> {
    thread::Builder::new()
        .name(name.into())
        .spawn(move || answer(ask()))
        .map(drop)
        .map_err(|_| PlatformError::Unavailable)
}

#[allow(unsafe_code)]
fn ask(owner: isize, wanted: &Dialog) -> Choice {
    let _apartment = Apartment::enter();
    let pattern = format!("*.{}", wanted.extension.unwrap_or("*"));
    // A name and a pattern, each with its end, and one more end after the last pair.
    let filter = wide(&format!("{} ({pattern})\0{pattern}\0", wanted.kind));
    let title = wide(wanted.title);
    // A name that is typed without an extension gets the suggested one.
    let typed = extension(wanted.name).map(wide);
    // The dialog starts with this name, and leaves the chosen path in its place.
    let mut path = wide(wanted.name);
    path.resize(PATH_UNITS, 0);
    let mut dialog = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner as HWND,
        lpstrFilter: filter.as_ptr(),
        nFilterIndex: 1,
        lpstrFile: path.as_mut_ptr(),
        nMaxFile: PATH_UNITS as u32,
        lpstrTitle: title.as_ptr(),
        lpstrDefExt: typed.as_ref().map_or(ptr::null(), |text| text.as_ptr()),
        Flags: OFN_EXPLORER
            | OFN_PATHMUSTEXIST
            | OFN_HIDEREADONLY
            | OFN_NOCHANGEDIR
            | OFN_DONTADDTORECENT
            | wanted.flags,
        ..Default::default()
    };
    // SAFETY: the call takes nothing and only reads this thread's number.
    DIALOG.store(unsafe { GetCurrentThreadId() }, Ordering::Release);
    let shown = Shown;
    // SAFETY: the call is one of the system's two dialogs. The structure has its own size, its texts
    // end with a zero and outlive the call, and the path's buffer is writable over the length given.
    // Windows checks the owner's handle.
    let chosen = unsafe { (wanted.call)(&mut dialog) } != 0;
    drop(shown);
    if !chosen {
        // SAFETY: the call takes nothing. Zero says that the user chose no file.
        return match unsafe { CommDlgExtendedError() } {
            0 => Ok(None),
            _ => Err(PlatformError::Unavailable),
        };
    }
    let end = path.iter().position(|unit| *unit == 0).unwrap_or(0);
    if end == 0 {
        return Err(PlatformError::Unavailable);
    }
    Ok(Some(PathBuf::from(OsString::from_wide(&path[..end]))))
}

pub(super) fn close() {
    // A dialog that was only just asked for has no window yet, so this tries more than once.
    let closing = thread::Builder::new().name("close-file".into()).spawn(|| {
        let mut target = 0;
        for _ in 0..CLOSE_ATTEMPTS {
            let shown = DIALOG.load(Ordering::Acquire);
            if target != 0 && shown != target {
                return;
            }
            target = shown;
            close_windows_of(target);
            thread::sleep(CLOSE_PAUSE);
        }
    });
    drop(closing);
}

#[allow(unsafe_code)]
fn close_windows_of(thread: u32) {
    if thread != 0 {
        // SAFETY: the callback has the documented signature and takes no data from here.
        unsafe { EnumThreadWindows(thread, Some(close_visible), 0) };
    }
}

/// The thread also has hidden windows of the system's own, which must stay.
#[allow(unsafe_code)]
unsafe extern "system" fn close_visible(window: HWND, _: LPARAM) -> BOOL {
    // SAFETY: both calls check the handle, and posting a message waits for nothing.
    unsafe {
        if IsWindowVisible(window) != 0 {
            PostMessageW(window, WM_CLOSE, 0, 0);
        }
    }
    1
}
