//! The desktop portal, which shows dialogs and opens addresses on every Linux desktop that has one.
//! It answers a request later, with a signal.

use std::sync::mpsc;
use std::time::Duration;

use dbus::Path;
use dbus::arg::{PropMap, Variant, prop_cast};
use dbus::blocking::Connection;
use dbus::message::MatchRule;

use crate::PlatformError;

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const REQUEST: &str = "org.freedesktop.portal.Request";
const DAEMON: &str = "org.freedesktop.DBus";
const DAEMON_PATH: &str = "/org/freedesktop/DBus";
const CALL_TIMEOUT: Duration = Duration::from_secs(25);
/// How often a waiting request looks whether it is still wanted.
const LOOK: Duration = Duration::from_millis(200);
/// A request's name has to be unique on its connection, and each one has its own.
const TOKEN: &str = "draftyak";

fn unavailable(_: dbus::Error) -> PlatformError {
    PlatformError::Unavailable
}

/// Asks once and waits for the answer for as long as `wanted` says. The answer is the first address
/// in it, if it has one. A user who said no is [`PlatformError::Refused`].
pub(crate) fn ask(
    interface: &str,
    method: &str,
    text: &str,
    mut options: PropMap,
    wanted: impl Fn() -> bool,
) -> Result<Option<String>, PlatformError> {
    let bus = Connection::new_session().map_err(unavailable)?;
    let daemon = bus.with_proxy(DAEMON, DAEMON_PATH, CALL_TIMEOUT);
    let _: (u32,) = daemon
        .method_call(DAEMON, "StartServiceByName", (PORTAL, 0u32))
        .map_err(unavailable)?;
    // Another program could send the same signal, but not under the portal's own name.
    let (portal,): (String,) = daemon
        .method_call(DAEMON, "GetNameOwner", (PORTAL,))
        .map_err(unavailable)?;
    let sender = bus.unique_name().trim_start_matches(':').replace('.', "_");
    let request = format!("{PORTAL_PATH}/request/{sender}/{TOKEN}");
    let (answers, answer) = mpsc::channel();
    let rule = MatchRule::new_signal(REQUEST, "Response")
        .with_strict_sender(portal.clone())
        .with_path(request.clone());
    bus.add_match(rule, move |(code, results): (u32, PropMap), _, _| {
        let first = prop_cast::<Vec<String>>(&results, "uris").and_then(|uris| uris.first());
        let _ = answers.send((code, first.cloned()));
        true
    })
    .map_err(unavailable)?;
    options.insert("handle_token".into(), Variant(Box::new(TOKEN.to_owned())));
    let (handle,): (Path<'static>,) = bus
        .with_proxy(portal.as_str(), PORTAL_PATH, CALL_TIMEOUT)
        .method_call(interface, method, ("", text, options))
        .map_err(unavailable)?;
    if *handle != *request {
        return Err(PlatformError::Unavailable);
    }
    loop {
        if let Ok((code, first)) = answer.try_recv() {
            return match code {
                0 => Ok(first),
                1 => Err(PlatformError::Refused),
                _ => Err(PlatformError::Unavailable),
            };
        }
        if !wanted() {
            // The portal closes its window.
            let _: Result<(), dbus::Error> = bus
                .with_proxy(portal.as_str(), request.as_str(), CALL_TIMEOUT)
                .method_call(REQUEST, "Close", ());
            return Err(PlatformError::Refused);
        }
        bus.process(LOOK).map_err(unavailable)?;
    }
}
