use std::ptr::NonNull;

use block2::RcBlock;
use objc2_app_kit::{NSWorkspace, NSWorkspaceDidWakeNotification};
use objc2_core_foundation::CFString;
use objc2_foundation::NSNotification;

use super::Resumed;
use crate::PlatformError;

const PREVENT_IDLE_SLEEP: &str = "PreventUserIdleSystemSleep";
/// `kIOPMAssertionLevelOn`.
const LEVEL_ON: u32 = 255;

#[allow(unsafe_code)]
#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOPMAssertionCreateWithName(
        kind: &CFString,
        level: u32,
        name: &CFString,
        id: *mut u32,
    ) -> i32;
    fn IOPMAssertionRelease(id: u32) -> i32;
}

pub(super) struct Hold(u32);

impl Drop for Hold {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: the id came from IOPMAssertionCreateWithName, and only this value releases it.
        unsafe { IOPMAssertionRelease(self.0) };
    }
}

#[allow(unsafe_code)]
pub(super) fn hold(who: &str, why: &str) -> Result<Hold, PlatformError> {
    let kind = CFString::from_str(PREVENT_IDLE_SLEEP);
    let name = CFString::from_str(&format!("{who}: {why}"));
    let mut id = 0;
    // SAFETY: both strings outlive the call, which retains what it keeps, and `id` is writable.
    match unsafe { IOPMAssertionCreateWithName(&kind, LEVEL_ON, &name, &mut id) } {
        0 => Ok(Hold(id)),
        _ => Err(PlatformError::Unavailable),
    }
}

#[allow(unsafe_code)]
pub(super) fn on_resume(resumed: Resumed) -> Result<(), PlatformError> {
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let block = RcBlock::new(move |_: NonNull<NSNotification>| resumed());
    // SAFETY: AppKit's own name, no object and no queue, so the block runs on the posting thread.
    // The block is Send and Sync, and the center keeps its own copy of it.
    let observer = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidWakeNotification),
            None,
            None,
            &block,
        )
    };
    // The observer stays registered for the rest of the process.
    std::mem::forget(observer);
    Ok(())
}
