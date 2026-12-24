//! Keeping the system awake, and hearing that it woke.

#[cfg_attr(windows, path = "power/windows.rs")]
#[cfg_attr(target_os = "macos", path = "power/macos.rs")]
#[cfg_attr(target_os = "linux", path = "power/linux.rs")]
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    path = "power/unsupported.rs"
)]
mod os;

use crate::PlatformError;

type Resumed = Box<dyn Fn() + Send + Sync>;

/// Keeps the system, not the display, awake until it is dropped. An explicit sleep, a closed lid
/// and the system's battery limits still win.
#[must_use = "the system may sleep again as soon as this is dropped"]
pub struct KeepAwake {
    _hold: os::Hold,
}

impl KeepAwake {
    /// The system's own power tools show `who` and `why` to every user of the computer.
    pub fn acquire(who: &str, why: &str) -> Result<Self, PlatformError> {
        os::hold(who, why).map(|hold| Self { _hold: hold })
    }
}

/// Calls `resumed` once after each wake for the rest of the process. The system picks the thread,
/// so `resumed` must neither block nor panic.
pub fn on_resume(resumed: impl Fn() + Send + Sync + 'static) -> Result<(), PlatformError> {
    os::on_resume(Box::new(resumed))
}

#[cfg(test)]
mod tests {
    use super::{KeepAwake, on_resume};
    use crate::PlatformError;

    #[test]
    fn this_system_holds_or_says_why_not() {
        let held = KeepAwake::acquire("DraftYak test", "checking keep-awake").map(drop);
        let listening = on_resume(|| {});
        if cfg!(any(windows, target_os = "macos")) {
            assert_eq!((held, listening), (Ok(()), Ok(())));
        } else {
            assert_ne!(listening, Err(PlatformError::Refused));
        }
    }
}
