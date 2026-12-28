//! Text on the clipboard, for the few that must not pass through a web page.

#[cfg_attr(windows, path = "clipboard/windows.rs")]
#[cfg_attr(target_os = "macos", path = "clipboard/macos.rs")]
#[cfg_attr(target_os = "linux", path = "clipboard/linux.rs")]
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    path = "clipboard/unsupported.rs"
)]
mod os;

#[cfg(not(target_os = "linux"))]
use crate::PlatformError;

/// The clipboard's text. `None` stands for anything that isn't text and for one of more than
/// `longest` bytes. Waits for other programs, and on macOS for the user where the system asks
/// whether this app may look.
#[cfg(not(target_os = "linux"))]
pub fn text(longest: usize) -> Result<Option<String>, PlatformError> {
    os::text(longest)
}

/// Replaces what the clipboard holds. The text is marked as one that the system and other programs
/// keep out of their histories, and as one that stays on this computer.
#[cfg(not(target_os = "linux"))]
pub fn copy(text: &str) -> Result<(), PlatformError> {
    os::copy(text)
}

#[cfg(target_os = "linux")]
pub use os::{copy, text_or_ask};
