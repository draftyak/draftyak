use std::ffi::c_void;
use std::ptr;

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Power::{
    DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, PowerClearRequest, PowerCreateRequest,
    PowerRegisterSuspendResumeNotification, PowerRequestSystemRequired, PowerSetRequest,
};
use windows_sys::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
use windows_sys::Win32::System::Threading::{
    POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC};

use super::Resumed;
use crate::PlatformError;

pub(super) struct Hold(HANDLE);

// SAFETY: a power request belongs to the process, so any thread may clear and close it.
#[allow(unsafe_code)]
unsafe impl Send for Hold {}

impl Drop for Hold {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: only this value owns the open handle. Closing it ends the request even where
        // clearing it fails.
        unsafe {
            PowerClearRequest(self.0, PowerRequestSystemRequired);
            CloseHandle(self.0);
        }
    }
}

#[allow(unsafe_code)]
pub(super) fn hold(who: &str, why: &str) -> Result<Hold, PlatformError> {
    let mut reason: Vec<u16> = format!("{who}: {why}").encode_utf16().chain([0]).collect();
    let context = REASON_CONTEXT {
        Version: POWER_REQUEST_CONTEXT_VERSION,
        Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
        Reason: REASON_CONTEXT_0 {
            SimpleReasonString: reason.as_mut_ptr(),
        },
    };
    // SAFETY: the context and its zero-terminated string outlive the call, which copies both.
    let handle = unsafe { PowerCreateRequest(&context) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(PlatformError::Unavailable);
    }
    let hold = Hold(handle);
    // SAFETY: `hold` owns the open handle and closes it on either path.
    if unsafe { PowerSetRequest(hold.0, PowerRequestSystemRequired) } == 0 {
        return Err(PlatformError::Unavailable);
    }
    Ok(hold)
}

/// `PBT_APMRESUMESUSPEND` follows only when a user is present, so counting it as well would report
/// one wake twice.
#[allow(unsafe_code)]
unsafe extern "system" fn on_broadcast(
    context: *const c_void,
    event: u32,
    _setting: *const c_void,
) -> u32 {
    if event == PBT_APMRESUMEAUTOMATIC {
        // SAFETY: `on_resume` registered this callback with a leaked `Resumed` as its context.
        let resumed = unsafe { &*context.cast::<Resumed>() };
        resumed();
    }
    ERROR_SUCCESS
}

#[allow(unsafe_code)]
pub(super) fn on_resume(resumed: Resumed) -> Result<(), PlatformError> {
    // The registration lasts until the process ends, and so must everything it points to.
    let context: &'static Resumed = Box::leak(Box::new(resumed));
    let parameters = Box::leak(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(on_broadcast),
        Context: ptr::from_ref(context).cast_mut().cast(),
    }));
    let mut registration = ptr::null_mut();
    // SAFETY: with DEVICE_NOTIFY_CALLBACK the recipient is a pointer to these parameters, which
    // stay valid for the rest of the process together with the context they carry.
    let code = unsafe {
        PowerRegisterSuspendResumeNotification(
            DEVICE_NOTIFY_CALLBACK,
            ptr::from_mut(parameters).cast(),
            &mut registration,
        )
    };
    if code == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(PlatformError::Unavailable)
    }
}

#[cfg(test)]
mod tests {
    use std::ptr;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};

    use windows_sys::Win32::System::Power::{
        CallNtPowerInformation, ES_SYSTEM_REQUIRED, SystemExecutionState,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, PBT_APMSUSPEND,
    };

    use super::{Resumed, hold, on_broadcast};

    #[allow(unsafe_code)]
    fn system_required() -> bool {
        let mut state = 0u32;
        // SAFETY: SystemExecutionState takes no input and writes one u32.
        let status = unsafe {
            CallNtPowerInformation(
                SystemExecutionState,
                ptr::null(),
                0,
                (&raw mut state).cast(),
                size_of::<u32>() as u32,
            )
        };
        assert_eq!(status, 0);
        state & ES_SYSTEM_REQUIRED != 0
    }

    // Windows shows the state of the whole computer, so the end of the hold shows only where no
    // other program holds it awake.
    #[test]
    fn a_hold_is_visible_in_the_systems_execution_state_and_ends_with_the_value() {
        let before = system_required();
        let held = hold("DraftYak test", "checking keep-awake").unwrap();
        assert!(system_required());
        drop(held);
        if !before {
            assert!(!system_required());
        }
    }

    #[test]
    #[allow(unsafe_code)]
    fn one_wake_is_reported_once() {
        let wakes = Arc::new(AtomicU32::new(0));
        let seen = wakes.clone();
        let resumed: Resumed = Box::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        });
        for event in [PBT_APMSUSPEND, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND] {
            // SAFETY: the context is a live `Resumed`, as the registration passes it.
            unsafe { on_broadcast(ptr::from_ref(&resumed).cast(), event, ptr::null()) };
        }
        assert_eq!(wakes.load(Ordering::SeqCst), 1);
    }
}
