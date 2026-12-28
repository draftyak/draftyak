use std::{hint::black_box, ptr, thread};

use windows_sys::Win32::Foundation::{ERROR_CANCELLED, ERROR_NO_ASSOCIATION, GetLastError};
use windows_sys::Win32::System::Com::{
    COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
};
use windows_sys::Win32::UI::Shell::{
    SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use super::OpenError;

/// Shell extensions may need COM, so the call gets a thread and an apartment of its own.
pub(super) fn open(address: &str) -> Result<(), OpenError> {
    let mut address = wide(address);
    let opened = thread::scope(|scope| {
        thread::Builder::new()
            .name("open-address".into())
            .spawn_scoped(scope, || execute(&address))
            .map_err(|_| OpenError::Failed)?
            .join()
            .unwrap_or(Err(OpenError::Failed))
    });
    // An address can hold a one-time secret, and this copy has done its work.
    address.fill(0);
    black_box(&address);
    opened
}

fn wide(text: &str) -> Vec<u16> {
    let mut wide = Vec::with_capacity(text.len() + 1);
    wide.extend(text.encode_utf16().chain([0]));
    wide
}

/// The address is the whole target. There are no parameters that a part of it could become.
fn request(verb: &[u16], address: &[u16]) -> SHELLEXECUTEINFOW {
    SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        // The thread ends right after the call, so the call has to finish first.
        fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: verb.as_ptr(),
        lpFile: address.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    }
}

#[allow(unsafe_code)]
fn execute(address: &[u16]) -> Result<(), OpenError> {
    let verb = wide("open");
    let mut request = request(&verb, address);
    let apartment = COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE;
    // SAFETY: this thread is new, so nothing else has chosen its apartment.
    if unsafe { CoInitializeEx(ptr::null(), apartment as u32) } < 0 {
        return Err(OpenError::Failed);
    }
    // SAFETY: the request has its own size, and both zero-terminated strings outlive the call.
    let error = match unsafe { ShellExecuteExW(&mut request) } {
        // SAFETY: reads this thread's last error, which the call above has just set.
        0 => Some(unsafe { GetLastError() }),
        _ => None,
    };
    // SAFETY: ends what this function began on this thread.
    unsafe { CoUninitialize() };
    match error {
        None => Ok(()),
        Some(ERROR_NO_ASSOCIATION) => Err(OpenError::NoBrowser),
        Some(ERROR_CANCELLED) => Err(OpenError::Cancelled),
        Some(_) => Err(OpenError::Failed),
    }
}

#[cfg(test)]
mod tests {
    use std::slice;

    use windows_sys::Win32::UI::Shell::{SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};

    use super::{request, wide};

    #[test]
    #[allow(unsafe_code)]
    fn the_whole_address_is_the_target_and_nothing_is_a_parameter() {
        let hostile = "https://a.example/%22%20--flag?a='&b=$(c);*!%PATH%#--d";
        let (verb, address) = (wide("open"), wide(hostile));
        let request = request(&verb, &address);
        assert_eq!(request.cbSize as usize, size_of::<SHELLEXECUTEINFOW>());
        assert_eq!(request.fMask, SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI);
        assert!(request.lpParameters.is_null() && request.lpDirectory.is_null());
        assert!(request.lpClass.is_null() && request.lpIDList.is_null());
        // SAFETY: the target is `address`, which has one unit more than the text has characters.
        let target = unsafe { slice::from_raw_parts(request.lpFile, hostile.len() + 1) };
        assert_eq!(
            String::from_utf16(target).unwrap(),
            format!("{hostile}\0"),
            "the target isn't the address"
        );
    }
}
