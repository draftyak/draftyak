//! What this process may do.

use std::ptr;

use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::Security::{
    GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// Whether this process runs with an administrator's full rights. Its per-user settings may then
/// belong to that administrator, not to the user at the screen. A failed look counts as elevated.
#[allow(unsafe_code)]
pub fn is_elevated() -> bool {
    let mut token = ptr::null_mut();
    // SAFETY: this process's pseudo handle is always valid, and `token` is writable.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return true;
    }
    let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 1 };
    let mut length = 0;
    // SAFETY: the token is open, and the buffer is a TOKEN_ELEVATION of the size given.
    let read = unsafe {
        GetTokenInformation(
            token,
            TokenElevation,
            (&raw mut elevation).cast(),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut length,
        )
    };
    // SAFETY: this function opened the token and uses it no further.
    unsafe { CloseHandle(token) };
    read == 0 || elevation.TokenIsElevated != 0
}
