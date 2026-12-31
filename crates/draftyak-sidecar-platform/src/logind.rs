//! logind's inhibitors and the signals that go with them.

use std::thread;
use std::time::Duration;

use dbus::arg::OwnedFd;
use dbus::blocking::Connection;
use dbus::message::MatchRule;

use crate::PlatformError;

const LOGIND: &str = "org.freedesktop.login1";
const PATH: &str = "/org/freedesktop/login1";
const MANAGER: &str = "org.freedesktop.login1.Manager";
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
/// Only how often a listener's thread looks up; a signal is handled as it arrives.
const LISTEN_TIMEOUT: Duration = Duration::from_secs(60);

pub(crate) fn failure(error: dbus::Error) -> PlatformError {
    match error.name() {
        Some(
            "org.freedesktop.DBus.Error.AccessDenied"
            | "org.freedesktop.DBus.Error.InteractiveAuthorizationRequired",
        ) => PlatformError::Refused,
        _ => PlatformError::Unavailable,
    }
}

/// logind ends the inhibitor once the returned descriptor is closed.
pub(crate) fn inhibit(
    what: &str,
    who: &str,
    why: &str,
    mode: &str,
) -> Result<OwnedFd, PlatformError> {
    let bus = Connection::new_system().map_err(failure)?;
    let (inhibitor,): (OwnedFd,) = bus
        .with_proxy(LOGIND, PATH, CALL_TIMEOUT)
        .method_call(MANAGER, "Inhibit", (what, who, why, mode))
        .map_err(failure)?;
    Ok(inhibitor)
}

/// Calls `on` with the flag of each `signal`, for the rest of the process: `true` before the system
/// sleeps or shuts down, `false` once it woke or the shutdown was called off.
pub(crate) fn follow(
    signal: &'static str,
    on: impl Fn(bool) + Send + 'static,
) -> Result<(), PlatformError> {
    let bus = Connection::new_system().map_err(failure)?;
    let rule = MatchRule::new_signal(MANAGER, signal)
        .with_sender(LOGIND)
        .with_path(PATH);
    bus.add_match(rule, move |(starts,): (bool,), _, _| {
        on(starts);
        true
    })
    .map_err(failure)?;
    thread::Builder::new()
        .name("logind".into())
        .spawn(move || while bus.process(LISTEN_TIMEOUT).is_ok() {})
        .map_err(|_| PlatformError::Unavailable)?;
    Ok(())
}
