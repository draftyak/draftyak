mod desktop;

use dbus::arg::OwnedFd;
use dbus::blocking::Connection;

use super::{Resumed, confirmed};
use crate::{PlatformError, logind};

pub(super) struct Hold {
    _logind: Option<OwnedFd>,
    /// The desktop ends its own inhibitors once this closes.
    _desktop: Option<Connection>,
}

/// With the hold comes whether it is confirmed.
pub(super) fn hold(who: &str, why: &str) -> Result<(Hold, bool), PlatformError> {
    let logind = logind::inhibit("idle", who, why, "block");
    let session = Connection::new_session().ok();
    let desktop = session
        .as_ref()
        .map_or_else(Vec::new, |bus| desktop::inhibit(bus, who, why));
    let confirmed = confirmed(logind.as_ref().map(drop).map_err(|error| *error), &desktop)?;
    let hold = Hold {
        _logind: logind.ok(),
        _desktop: session,
    };
    Ok((hold, confirmed))
}

pub(super) fn on_resume(resumed: Resumed) -> Result<(), PlatformError> {
    logind::follow("PrepareForSleep", move |sleeps| {
        if !sleeps {
            resumed();
        }
    })
}
