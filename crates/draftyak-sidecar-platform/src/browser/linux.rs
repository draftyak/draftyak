use std::io::ErrorKind;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use dbus::Path;
use dbus::arg::PropMap;
use dbus::blocking::Connection;
use dbus::message::MatchRule;

use super::OpenError;
use super::program::{Ran, run};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const OPEN_URI: &str = "org.freedesktop.portal.OpenURI";
const REQUEST: &str = "org.freedesktop.portal.Request";
/// The first call may have to start the portal.
const CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// The portal may ask which browser to use. A question that nobody answers is taken back.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(120);
const XDG_OPEN: &str = "/usr/bin/xdg-open";

/// What the portal made of one request.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Portal {
    Opened,
    Cancelled,
    /// The address may still be on its way, so nothing else may open it as well.
    Unanswered,
    /// There is no portal, or it couldn't open the address.
    Unable,
}

pub(super) fn open(address: &str) -> Result<(), OpenError> {
    match portal(address) {
        Portal::Opened => Ok(()),
        Portal::Cancelled => Err(OpenError::Cancelled),
        Portal::Unanswered => Err(OpenError::Failed),
        Portal::Unable => match run(XDG_OPEN, address) {
            Ok(ran) => opened(ran),
            Err(error) if error.kind() == ErrorKind::NotFound => Err(OpenError::NoBrowser),
            Err(_) => Err(OpenError::Failed),
        },
    }
}

/// The exit codes that xdg-open documents.
fn opened(ran: Ran) -> Result<(), OpenError> {
    match ran {
        Ran::Ended(Some(0)) | Ran::StillRunning => Ok(()),
        Ran::Ended(Some(3)) => Err(OpenError::NoBrowser),
        Ran::Ended(_) => Err(OpenError::Failed),
    }
}

/// The response codes of a portal request.
fn answered(response: u32) -> Portal {
    match response {
        0 => Portal::Opened,
        1 => Portal::Cancelled,
        _ => Portal::Unable,
    }
}

fn refused(error: &dbus::Error) -> Portal {
    match error.name() {
        Some(
            "org.freedesktop.DBus.Error.NoReply"
            | "org.freedesktop.DBus.Error.Timeout"
            | "org.freedesktop.DBus.Error.TimedOut",
        ) => Portal::Unanswered,
        _ => Portal::Unable,
    }
}

fn portal(address: &str) -> Portal {
    match ask(address) {
        Ok(answer) => answer,
        Err(error) => refused(&error),
    }
}

fn ask(address: &str) -> Result<Portal, dbus::Error> {
    let bus = Connection::new_session()?;
    let (response, responses) = mpsc::channel();
    // The answer can come before the call returns the request's path, so this listens first.
    let rule = MatchRule::new_signal(REQUEST, "Response").with_sender(PORTAL);
    bus.add_match(rule, move |(code,): (u32,), _, message| {
        let path = message.path().map(Path::into_static);
        response.send((path, code)).is_ok()
    })?;
    let (request,): (Path<'static>,) = bus
        .with_proxy(PORTAL, PORTAL_PATH, CALL_TIMEOUT)
        .method_call(OPEN_URI, "OpenURI", ("", address, PropMap::new()))?;
    let asked = Instant::now();
    loop {
        for (path, code) in responses.try_iter() {
            if path.as_ref() == Some(&request) {
                return Ok(answered(code));
            }
        }
        let left = ANSWER_TIMEOUT.saturating_sub(asked.elapsed());
        if left.is_zero() || bus.process(left).is_err() {
            let _: Result<(), _> =
                bus.with_proxy(PORTAL, request, CALL_TIMEOUT)
                    .method_call(REQUEST, "Close", ());
            return Ok(Portal::Unanswered);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Portal, answered, opened, refused};
    use crate::browser::OpenError;
    use crate::browser::program::Ran;

    #[test]
    fn every_answer_of_the_portal_and_of_xdg_open_has_its_own_meaning() {
        for (code, meaning) in [
            (0, Portal::Opened),
            (1, Portal::Cancelled),
            (2, Portal::Unable),
            (7, Portal::Unable),
        ] {
            assert_eq!(answered(code), meaning);
        }
        for (ran, meaning) in [
            (Ran::Ended(Some(0)), Ok(())),
            (Ran::StillRunning, Ok(())),
            (Ran::Ended(Some(1)), Err(OpenError::Failed)),
            (Ran::Ended(Some(3)), Err(OpenError::NoBrowser)),
            (Ran::Ended(Some(4)), Err(OpenError::Failed)),
            (Ran::Ended(None), Err(OpenError::Failed)),
        ] {
            assert_eq!(opened(ran), meaning);
        }
    }

    #[test]
    fn only_a_portal_that_surely_did_nothing_makes_way_for_the_second_choice() {
        let error = |name: &str| dbus::Error::new_custom(name, "synthetic");
        for name in ["NoReply", "Timeout", "TimedOut"] {
            let name = format!("org.freedesktop.DBus.Error.{name}");
            assert_eq!(refused(&error(&name)), Portal::Unanswered);
        }
        for name in ["ServiceUnknown", "UnknownMethod", "NoServer"] {
            let name = format!("org.freedesktop.DBus.Error.{name}");
            assert_eq!(refused(&error(&name)), Portal::Unable);
        }
    }
}
