//! The desktop system calls that need unsafe code or a system service. The app itself forbids
//! unsafe code, so each such call lives here behind a safe function.
#![deny(unsafe_code, unsafe_op_in_unsafe_fn)]

#[cfg(windows)]
mod apartment;
pub mod browser;
#[cfg(not(target_os = "linux"))]
pub mod clipboard;
pub mod disk;
pub mod files;
#[cfg(target_os = "linux")]
mod logind;
#[cfg(target_os = "linux")]
mod portal;
pub mod power;
#[cfg(windows)]
pub mod process;
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[cfg_attr(target_os = "macos", path = "session/macos.rs")]
#[cfg_attr(target_os = "linux", path = "session/linux.rs")]
pub mod session;

/// Why the system didn't do it, without any text of the system's own.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PlatformError {
    /// The system's policy said no.
    Refused,
    /// The call failed, or the service behind it is missing.
    Unavailable,
}
