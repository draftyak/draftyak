//! Windows gives each window station a clipboard of its own. This process moves to a new station
//! first, so the clipboard of the person at the screen is neither read nor changed.
#![cfg(windows)]

use std::{ffi::c_void, ptr};

use draftyak_sidecar_platform::clipboard::{copy, text};
use windows_sys::Win32::Foundation::{WAIT_ABANDONED, WAIT_OBJECT_0};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW,
};
use windows_sys::Win32::System::Threading::{CreateMutexW, WaitForSingleObject};
use windows_sys::core::w;

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateWindowStationW(
        name: *const u16,
        flags: u32,
        access: u32,
        security: *const c_void,
    ) -> *mut c_void;
    fn SetProcessWindowStation(station: *mut c_void) -> i32;
    fn CreateDesktopW(
        name: *const u16,
        device: *const u16,
        mode: *const c_void,
        flags: u32,
        access: u32,
        security: *const c_void,
    ) -> *mut c_void;
    fn SetThreadDesktop(desktop: *mut c_void) -> i32;
}

const EVERYTHING_THERE: u32 = 0x37f;
const EVERYTHING_ON_IT: u32 = 0x1ff;
const A_MINUTE: u32 = 60_000;

/// The station that this test moves to is the same one in every run of this logon, so a second run at
/// the same time would change the texts of this one. The turn ends with this thread.
fn wait_for_a_turn() {
    // SAFETY: the name ends with a zero, and the handle stays open as long as this process.
    let ended = unsafe {
        let turn = CreateMutexW(ptr::null(), 0, w!("DraftYak clipboard test"));
        WaitForSingleObject(turn, A_MINUTE)
    };
    assert!([WAIT_OBJECT_0, WAIT_ABANDONED].contains(&ended), "no turn");
}

/// The station and its desktop last as long as this process.
fn move_to_an_own_station() {
    let nothing = ptr::null();
    // SAFETY: the system names the station, both handles stay open, and this thread has no window.
    unsafe {
        let station = CreateWindowStationW(ptr::null(), 0, EVERYTHING_THERE, nothing);
        assert!(!station.is_null(), "no station");
        assert_ne!(SetProcessWindowStation(station), 0, "not on the station");
        let name = w!("DraftYak clipboard test");
        let desktop = CreateDesktopW(name, ptr::null(), nothing, 0, EVERYTHING_ON_IT, nothing);
        assert!(!desktop.is_null(), "no desktop");
        assert_ne!(SetThreadDesktop(desktop), 0, "not on the desktop");
    }
}

/// Every process of this logon gets the same station, so an earlier run may have left its last text.
fn empty() {
    // SAFETY: no window owns the clipboard, and it is closed again at once.
    unsafe {
        assert_ne!(OpenClipboard(ptr::null_mut()), 0, "the clipboard is busy");
        assert_ne!(EmptyClipboard(), 0);
        assert_ne!(CloseClipboard(), 0);
    }
}

fn holds(format: u32) -> bool {
    // SAFETY: only asks whether the format is there.
    unsafe { IsClipboardFormatAvailable(format) != 0 }
}

#[test]
fn a_text_is_read_within_its_limit_and_copied_without_a_history() {
    wait_for_a_turn();
    move_to_an_own_station();
    empty();
    assert_eq!(text(64), Ok(None), "there is nothing yet");

    let name = w!("ExcludeClipboardContentFromMonitorProcessing");
    // SAFETY: the name ends with a zero.
    let private = unsafe { RegisterClipboardFormatW(name) };
    for copied in ["draftyak-pair:v1:DYTEST_-", "K\u{fc}che \u{1f511}", ""] {
        assert_eq!(copy(copied), Ok(()));
        assert_eq!(text(copied.len()), Ok(Some(copied.to_owned())));
        assert_eq!(text(4096), Ok(Some(copied.to_owned())));
        assert!(holds(private), "a history would keep it");
        if !copied.is_empty() {
            assert_eq!(text(copied.len() - 1), Ok(None), "too long");
        }
    }
}
