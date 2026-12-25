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

use super::{Answer, Choice, Dialog, NewFile, Question, extension};
use crate::PlatformError;
use crate::apartment::Apartment;

/// The longest path that Windows knows, with its end.
const PATH_UNITS: usize = 32_768;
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
struct Form<'a> {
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
    dialog: Dialog,
    owner: isize,
    question: Question,
    answer: Answer,
) -> Result<(), PlatformError> {
    on_its_own_thread("open-file", answer, move || {
        let form = Form {
            call: GetOpenFileNameW,
            flags: OFN_FILEMUSTEXIST,
            title: question.title,
            kind: question.kind,
            extension: Some(question.extension),
            name: "",
        };
        ask(dialog, owner, &form)
    })
}

pub(super) fn save(
    dialog: Dialog,
    owner: isize,
    question: NewFile,
    name: String,
    answer: Answer,
) -> Result<(), PlatformError> {
    on_its_own_thread("save-file", answer, move || {
        ask(dialog, owner, &saving(question, &name))
    })
}

fn saving(question: NewFile, name: &str) -> Form<'_> {
    Form {
        call: GetSaveFileNameW,
        // Whether the folder takes the file shows when it is written, so the dialog doesn't try it
        // out with a file of its own. A shortcut stands for itself, not for its target.
        flags: OFN_OVERWRITEPROMPT
            | OFN_NOTESTFILECREATE
            | OFN_NOREADONLYRETURN
            | OFN_NODEREFERENCELINKS,
        title: question.title,
        kind: question.kind,
        extension: extension(name),
        name,
    }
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
fn ask(dialog: Dialog, owner: isize, form: &Form) -> Choice {
    let _apartment = Apartment::enter();
    let pattern = format!("*.{}", form.extension.unwrap_or("*"));
    // A name and a pattern, each with its end, and one more end after the last pair.
    let filter = wide(&format!("{} ({pattern})\0{pattern}\0", form.kind));
    let title = wide(form.title);
    // A name that is typed without an extension gets the suggested one.
    let typed = extension(form.name).map(wide);
    // The dialog starts with this name, and leaves the chosen path in its place.
    let mut path = wide(form.name);
    path.resize(PATH_UNITS, 0);
    let mut parameters = OPENFILENAMEW {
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
            | form.flags,
        ..Default::default()
    };
    // SAFETY: the call takes nothing and only reads this thread's number.
    DIALOG.store(unsafe { GetCurrentThreadId() }, Ordering::Release);
    let shown = Shown;
    if !dialog.is_wanted() {
        return Ok(None);
    }
    // SAFETY: the call is one of the system's two dialogs. The structure has its own size, its texts
    // end with a zero and outlive the call, and the path's buffer is writable over the length given.
    // Windows checks the owner's handle.
    let chosen = unsafe { (form.call)(&mut parameters) } != 0;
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

pub(super) fn close(dialog: Dialog) {
    // Its window may come a good while after it was asked for, and has windows of its own, so this
    // goes on until the dialog is over.
    let closing = move || loop {
        let shown = DIALOG.load(Ordering::Acquire);
        if !dialog.is_open() {
            return;
        }
        close_windows_of(shown);
        thread::sleep(CLOSE_PAUSE);
    };
    let _ = thread::Builder::new()
        .name("close-file".into())
        .spawn(closing);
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

#[cfg(test)]
#[allow(unsafe_code)]
mod tests {
    use std::path::Path;
    use std::ptr;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    use windows_sys::Win32::UI::Controls::Dialogs::{OFN_OVERWRITEPROMPT, OPENFILENAMEW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, MSG, WM_CLOSE,
        WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP, WS_VISIBLE,
    };
    use windows_sys::core::{BOOL, PCWSTR};

    use super::{Form, PATH_UNITS, ask, on_its_own_thread, saving, wide};
    use crate::files::{Dialog, NewFile, close, one, tests::turn};

    const QUESTION: NewFile = NewFile {
        title: "Save the report",
        kind: "Report",
    };

    fn text(at: PCWSTR, units: usize) -> String {
        // SAFETY: the tests ask only for as many units as the text at this place has.
        let units = unsafe { std::slice::from_raw_parts(at, units) };
        String::from_utf16(units).unwrap()
    }

    /// Checks what the system would get, and answers with a path.
    unsafe extern "system" fn chooses(form: *mut OPENFILENAMEW) -> BOOL {
        // SAFETY: `ask` gives a complete structure whose buffer is this long.
        let form = unsafe { &mut *form };
        assert_eq!(form.lStructSize as usize, size_of::<OPENFILENAMEW>());
        assert_eq!(form.nMaxFile as usize, PATH_UNITS);
        assert_ne!(form.Flags & OFN_OVERWRITEPROMPT, 0);
        assert_eq!(text(form.lpstrTitle, 16), "Save the report\0");
        assert_eq!(text(form.lpstrFile, 11), "report.pdf\0");
        assert_eq!(text(form.lpstrDefExt, 4), "pdf\0");
        assert_eq!(text(form.lpstrFilter, 22), "Report (*.pdf)\0*.pdf\0\0");
        for (at, unit) in wide(r"C:\DYTEST\chosen.pdf").into_iter().enumerate() {
            // SAFETY: the buffer is far longer than this path.
            unsafe { form.lpstrFile.add(at).write(unit) };
        }
        1
    }

    unsafe extern "system" fn never(_: *mut OPENFILENAMEW) -> BOOL {
        panic!("a dialog opened that nobody waits for");
    }

    /// Opens a window after a while, far off the screen, and waits until someone closes it.
    unsafe extern "system" fn late(_: *mut OPENFILENAMEW) -> BOOL {
        thread::sleep(Duration::from_millis(2_600));
        let class = wide("STATIC");
        // SAFETY: the class is one of the system's, the texts outlive the call, and the window and
        // its messages stay on this thread.
        unsafe {
            let window = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                class.as_ptr(),
                class.as_ptr(),
                WS_POPUP | WS_VISIBLE,
                -32_000,
                -32_000,
                1,
                1,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
            );
            assert!(!window.is_null());
            let mut message = MSG::default();
            while GetMessageW(&mut message, ptr::null_mut(), 0, 0) > 0 {
                if message.message == WM_CLOSE {
                    DestroyWindow(window);
                    break;
                }
                DispatchMessageW(&message);
            }
        }
        0
    }

    #[test]
    fn the_dialog_gets_the_name_and_gives_back_the_path() {
        let _turn = turn();
        let form = Form {
            call: chooses,
            ..saving(QUESTION, "report.pdf")
        };
        let chosen = ask(Dialog(u64::MAX), 0, &form).unwrap().unwrap();
        assert_eq!(chosen, Path::new(r"C:\DYTEST\chosen.pdf"));
    }

    #[test]
    fn a_dialog_that_is_closed_before_its_turn_stays_away() {
        let _turn = turn();
        let mut answer = None;
        let dialog = one(drop, |_, given| {
            answer = Some(given);
            Ok(())
        });
        let dialog = dialog.unwrap();
        close(dialog);
        let form = Form {
            call: never,
            ..saving(QUESTION, "report.pdf")
        };
        let asked = ask(dialog, 0, &form);
        assert_eq!(asked, Ok(None));
        answer.unwrap()(asked);
    }

    #[test]
    fn a_dialog_that_opens_late_is_closed_all_the_same() {
        let _turn = turn();
        let (answers, answer) = mpsc::channel();
        let show = |dialog, answer| {
            on_its_own_thread("late-file", answer, move || {
                let form = Form {
                    call: late,
                    ..saving(QUESTION, "report.pdf")
                };
                ask(dialog, 0, &form)
            })
        };
        let dialog = one(move |choice| answers.send(choice).unwrap(), show).unwrap();
        // By now it is past its last look.
        thread::sleep(Duration::from_millis(300));
        close(dialog);
        let answer = answer.recv_timeout(Duration::from_secs(20));
        assert_eq!(answer, Ok(Ok(None)));
        assert!(!dialog.is_open());
    }
}
