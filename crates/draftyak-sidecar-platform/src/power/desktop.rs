//! The services with which a desktop puts an idle computer to sleep. Those of GNOME and Xfce go by
//! their own lists of inhibitors and never look at logind's.

use std::time::Duration;

use dbus::arg::AppendAll;
use dbus::blocking::Connection;

use crate::{PlatformError, logind};

const DAEMON: &str = "org.freedesktop.DBus";
const DAEMON_PATH: &str = "/org/freedesktop/DBus";
const CALL_TIMEOUT: Duration = Duration::from_secs(5);

/// GNOME's. Its settings daemon suspends unless an inhibitor here has the flag for that.
const SESSION: &str = "org.gnome.SessionManager";
const SESSION_PATH: &str = "/org/gnome/SessionManager";
const SUSPEND: u32 = 4;

/// The power managers' of KDE and Xfce.
const POWER: &str = "org.freedesktop.PowerManagement";
const POWER_PATH: &str = "/org/freedesktop/PowerManagement/Inhibit";
const POWER_INHIBIT: &str = "org.freedesktop.PowerManagement.Inhibit";

/// Asks each one that runs to keep the computer awake for as long as `bus` stays open.
pub(super) fn inhibit(bus: &Connection, who: &str, why: &str) -> Vec<Result<(), PlatformError>> {
    let session = (who, 0u32, why, SUSPEND);
    let session = ask(bus, SESSION, SESSION_PATH, SESSION, session);
    let power = ask(bus, POWER, POWER_PATH, POWER_INHIBIT, (who, why));
    session.into_iter().chain(power).collect()
}

/// `None` while the service doesn't run. A call by its name could start it, so its owner is called.
fn ask(
    bus: &Connection,
    service: &str,
    path: &str,
    interface: &str,
    what: impl AppendAll,
) -> Option<Result<(), PlatformError>> {
    let (owner,): (String,) = bus
        .with_proxy(DAEMON, DAEMON_PATH, CALL_TIMEOUT)
        .method_call(DAEMON, "GetNameOwner", (service,))
        .ok()?;
    let agreed = bus
        .with_proxy(owner, path, CALL_TIMEOUT)
        .method_call(interface, "Inhibit", what);
    Some(agreed.map_err(logind::failure))
}

#[cfg(test)]
mod tests;
