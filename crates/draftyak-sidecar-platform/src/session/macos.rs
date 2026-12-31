//! The Dock's Quit, the menu's Quit and the end of the session, which all ask AppKit to end the app.

use std::ptr;
use std::sync::OnceLock;

use objc2::ffi::class_addMethod;
use objc2::runtime::{AnyObject, Imp, Sel};
use objc2::{MainThreadMarker, sel};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};

use crate::PlatformError;

type MayEnd = Box<dyn Fn() -> bool + Send + Sync>;

static MAY_END: OnceLock<MayEnd> = OnceLock::new();
/// "Q@:@" as C reads it.
static SIGNATURE: [u8; 5] = [b'Q', b'@', b':', b'@', 0];

extern "C-unwind" fn should_terminate(
    _delegate: &AnyObject,
    _selector: Sel,
    _app: &NSApplication,
) -> NSApplicationTerminateReply {
    if MAY_END.get().is_none_or(|may_end| may_end()) {
        NSApplicationTerminateReply::TerminateNow
    } else {
        NSApplicationTerminateReply::TerminateCancel
    }
}

/// Asks `may_end` whenever the system wants the app to end. `false` calls that off, and the app ends
/// itself when it is ready. It runs on the main thread, where this has to be called too, once and
/// after the app's delegate is set.
#[allow(unsafe_code)]
pub fn on_terminate(
    may_end: impl Fn() -> bool + Send + Sync + 'static,
) -> Result<(), PlatformError> {
    let main = MainThreadMarker::new().ok_or(PlatformError::Unavailable)?;
    let app = NSApplication::sharedApplication(main);
    let delegate = app.delegate().ok_or(PlatformError::Unavailable)?;
    MAY_END
        .set(Box::new(may_end))
        .map_err(|_| PlatformError::Unavailable)?;
    let object: &AnyObject = (*delegate).as_ref();
    let method: extern "C-unwind" fn(
        &AnyObject,
        Sel,
        &NSApplication,
    ) -> NSApplicationTerminateReply = should_terminate;
    // SAFETY: the function has the signature AppKit documents for this method, which "Q@:@" encodes:
    // an NSUInteger from the receiver, the selector and one object. Imp only erases its type. The
    // call adds the method or, where the class has one already, changes nothing.
    let added = unsafe {
        class_addMethod(
            ptr::from_ref(object.class()).cast_mut(),
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<
                extern "C-unwind" fn(
                    &AnyObject,
                    Sel,
                    &NSApplication,
                ) -> NSApplicationTerminateReply,
                Imp,
            >(method),
            SIGNATURE.as_ptr().cast(),
        )
    };
    if !added.as_bool() {
        return Err(PlatformError::Unavailable);
    }
    // AppKit looks at a delegate's optional methods when it is set.
    app.setDelegate(None);
    app.setDelegate(Some(&delegate));
    Ok(())
}
