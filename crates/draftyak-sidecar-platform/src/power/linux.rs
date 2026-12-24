use dbus::arg::OwnedFd;

use super::Resumed;
use crate::{PlatformError, logind};

pub(super) struct Hold {
    _inhibitor: OwnedFd,
}

pub(super) fn hold(who: &str, why: &str) -> Result<Hold, PlatformError> {
    logind::inhibit("idle", who, why, "block").map(|inhibitor| Hold {
        _inhibitor: inhibitor,
    })
}

pub(super) fn on_resume(resumed: Resumed) -> Result<(), PlatformError> {
    logind::follow("PrepareForSleep", move |sleeps| {
        if !sleeps {
            resumed();
        }
    })
}
