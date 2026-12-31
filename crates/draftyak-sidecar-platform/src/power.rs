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
/// and the system's battery limits still win. GNOME with systemd 257 or later is the exception: it
/// refuses an explicit sleep meanwhile.
#[must_use = "the system may sleep again as soon as this is dropped"]
pub struct KeepAwake {
    _hold: os::Hold,
    confirmed: bool,
}

impl KeepAwake {
    /// The system's own power tools show `who` and `why` to every user of the computer.
    pub fn acquire(who: &str, why: &str) -> Result<Self, PlatformError> {
        #[cfg(target_os = "linux")]
        let (hold, confirmed) = os::hold(who, why)?;
        #[cfg(not(target_os = "linux"))]
        let (hold, confirmed) = (os::hold(who, why)?, true);
        Ok(Self {
            _hold: hold,
            confirmed,
        })
    }

    /// `false` when a Linux desktop may still put the computer to sleep, because it didn't agree or
    /// isn't one of those that can be asked.
    pub fn is_confirmed(&self) -> bool {
        self.confirmed
    }
}

/// Weighs what logind said and what each service of the desktop said that runs. A desktop may go by
/// its own list alone, so without its yes a hold is worth something but not confirmed.
#[cfg(any(test, target_os = "linux"))]
fn confirmed(
    logind: Result<(), PlatformError>,
    desktop: &[Result<(), PlatformError>],
) -> Result<bool, PlatformError> {
    let answers = || desktop.iter().copied().chain([logind]);
    if answers().any(|answer| answer.is_ok()) {
        return Ok(!desktop.is_empty() && desktop.iter().all(Result::is_ok));
    }
    let refused = answers().any(|answer| answer == Err(PlatformError::Refused));
    Err(if refused {
        PlatformError::Refused
    } else {
        PlatformError::Unavailable
    })
}

/// Calls `resumed` once after each wake for the rest of the process. The system picks the thread,
/// so `resumed` must neither block nor panic.
pub fn on_resume(resumed: impl Fn() + Send + Sync + 'static) -> Result<(), PlatformError> {
    os::on_resume(Box::new(resumed))
}

#[cfg(test)]
mod tests {
    use super::{KeepAwake, confirmed, on_resume};
    use crate::PlatformError::{self, Refused, Unavailable};

    #[test]
    fn this_system_holds_or_says_why_not() {
        let held = KeepAwake::acquire("DraftYak test", "checking keep-awake");
        let held = held.map(|held| held.is_confirmed());
        let listening = on_resume(|| {});
        if cfg!(any(windows, target_os = "macos")) {
            assert_eq!((held, listening), (Ok(true), Ok(())));
        } else {
            assert_ne!(listening, Err(PlatformError::Refused));
        }
    }

    #[test]
    fn a_hold_is_confirmed_only_by_every_service_of_the_desktop() {
        for (logind, desktop, worth) in [
            (Ok(()), vec![Ok(())], Ok(true)),
            (Err(Refused), vec![Ok(())], Ok(true)),
            (Ok(()), vec![Ok(()), Ok(())], Ok(true)),
            (Ok(()), vec![], Ok(false)),
            (Ok(()), vec![Err(Refused)], Ok(false)),
            (Ok(()), vec![Ok(()), Err(Unavailable)], Ok(false)),
            (Err(Unavailable), vec![Err(Refused), Ok(())], Ok(false)),
            (Err(Refused), vec![], Err(Refused)),
            (Err(Unavailable), vec![], Err(Unavailable)),
            (Err(Unavailable), vec![Err(Refused)], Err(Refused)),
            (Err(Refused), vec![Err(Unavailable)], Err(Refused)),
        ] {
            assert_eq!(confirmed(logind, &desktop), worth, "{logind:?} {desktop:?}");
        }
    }
}
