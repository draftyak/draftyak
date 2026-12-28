use objc2::{rc::autoreleasepool, sel};
use objc2_app_kit::{
    NSPasteboard, NSPasteboardAccessBehavior, NSPasteboardContentsOptions, NSPasteboardType,
    NSPasteboardTypeString,
};
use objc2_foundation::{NSObjectProtocol, NSString};

use crate::PlatformError;

#[allow(unsafe_code)]
fn plain() -> &'static NSPasteboardType {
    // SAFETY: AppKit's own constant.
    unsafe { NSPasteboardTypeString }
}

/// Whether the system's settings keep this app from what others copied. Then there never seems to be
/// anything. macOS has this setting since 15.4.
fn kept_out(board: &NSPasteboard) -> bool {
    board.respondsToSelector(sel!(accessBehavior))
        && board.accessBehavior() == NSPasteboardAccessBehavior::AlwaysDeny
}

pub(super) fn text(longest: usize) -> Result<Option<String>, PlatformError> {
    autoreleasepool(|_| {
        let board = NSPasteboard::generalPasteboard();
        if kept_out(&board) {
            return Err(PlatformError::Refused);
        }
        Ok(board
            .stringForType(plain())
            .filter(|text| text.len() <= longest)
            .map(|text| text.to_string()))
    })
}

pub(super) fn copy(text: &str) -> Result<(), PlatformError> {
    autoreleasepool(|_| {
        let board = NSPasteboard::generalPasteboard();
        // Empties it, and what comes in stays off the user's other devices.
        board.prepareForNewContentsWithOptions(NSPasteboardContentsOptions::CurrentHostOnly);
        // The mark that programs with a history look for.
        let concealed = NSString::from_str("org.nspasteboard.ConcealedType");
        if board.setString_forType(&NSString::new(), &concealed)
            && board.setString_forType(&NSString::from_str(text), plain())
        {
            Ok(())
        } else {
            Err(PlatformError::Unavailable)
        }
    })
}
