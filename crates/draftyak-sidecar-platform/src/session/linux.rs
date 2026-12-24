//! The desktop session: whether it shows tray icons, and the computer's shutdown.

use std::time::Duration;

use dbus::blocking::Connection;
use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;

use crate::{PlatformError, logind};

const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const CALL_TIMEOUT: Duration = Duration::from_secs(2);

/// Whether a panel shows tray icons right now. GNOME has none without an extension.
pub fn tray_host() -> bool {
    Connection::new_session().is_ok_and(|bus| {
        bus.with_proxy(WATCHER, "/StatusNotifierWatcher", CALL_TIMEOUT)
            .get(WATCHER, "IsStatusNotifierHostRegistered")
            .unwrap_or(false)
    })
}

/// Holds up a shutdown or restart of the computer until this process ends, for at most the time
/// logind allows, and calls `begins` when one starts.
pub fn on_shutdown(
    who: &str,
    why: &str,
    begins: impl Fn() + Send + 'static,
) -> Result<(), PlatformError> {
    logind::follow("PrepareForShutdown", move |shuts_down| {
        if shuts_down {
            begins();
        }
    })?;
    // The process's end closes it.
    std::mem::forget(logind::inhibit("shutdown", who, why, "delay")?);
    Ok(())
}
