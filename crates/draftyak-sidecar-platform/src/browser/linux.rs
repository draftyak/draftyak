use std::time::{Duration, Instant};

use dbus::arg::PropMap;
use dbus::blocking::Connection;
use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;

use super::OpenError;
use crate::{PlatformError, portal};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const OPENER: &str = "org.freedesktop.portal.OpenURI";
/// The portal answers once a program has the address, which can take the user's choice of one.
const ANSWER_TIME: Duration = Duration::from_secs(120);
const LOOK_TIME: Duration = Duration::from_secs(5);

pub(super) fn open(address: &str) -> Result<(), OpenError> {
    let asked = Instant::now();
    let late = || asked.elapsed() >= ANSWER_TIME;
    portal::ask(OPENER, "OpenURI", address, PropMap::new(), || !late())
        .map(drop)
        .map_err(|error| meaning(error, late(), has_opener))
}

/// A request that was taken back after too long looks like the user's no.
fn meaning(error: PlatformError, late: bool, has_opener: impl FnOnce() -> bool) -> OpenError {
    match error {
        PlatformError::Refused if !late => OpenError::Cancelled,
        PlatformError::Unavailable if !has_opener() => OpenError::NoBrowser,
        _ => OpenError::Failed,
    }
}

/// Whether this system has a portal that opens addresses.
fn has_opener() -> bool {
    let version = Connection::new_session().and_then(|bus| {
        bus.with_proxy(PORTAL, PORTAL_PATH, LOOK_TIME)
            .get::<u32>(OPENER, "version")
    });
    version.map_or_else(|error| is_silence(&error), |_| true)
}

/// A portal that only gives no answer isn't missing.
fn is_silence(error: &dbus::Error) -> bool {
    matches!(
        error.name(),
        Some(
            "org.freedesktop.DBus.Error.NoReply"
                | "org.freedesktop.DBus.Error.Timeout"
                | "org.freedesktop.DBus.Error.TimedOut"
        )
    )
}

#[cfg(test)]
mod tests {
    use super::{is_silence, meaning};
    use crate::PlatformError::{Refused, Unavailable};
    use crate::browser::OpenError;

    #[test]
    fn a_no_a_late_answer_and_a_missing_portal_are_told_apart() {
        for (error, late, has_opener, told) in [
            (Refused, false, true, OpenError::Cancelled),
            (Refused, true, true, OpenError::Failed),
            (Unavailable, false, false, OpenError::NoBrowser),
            (Unavailable, false, true, OpenError::Failed),
        ] {
            assert_eq!(meaning(error, late, || has_opener), told);
        }
    }

    #[test]
    fn a_portal_without_an_answer_is_not_a_missing_one() {
        for (name, silent) in [
            ("NoReply", true),
            ("Timeout", true),
            ("TimedOut", true),
            ("ServiceUnknown", false),
            ("InvalidArgs", false),
            ("UnknownInterface", false),
            ("NoServer", false),
        ] {
            let name = format!("org.freedesktop.DBus.Error.{name}");
            let error = dbus::Error::new_custom(name.as_str(), "synthetic");
            assert_eq!(is_silence(&error), silent, "{name}");
        }
    }
}
