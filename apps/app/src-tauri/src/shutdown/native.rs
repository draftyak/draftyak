//! The ends the system starts: the last window closes, the session ends, or macOS asks the app to
//! quit.

use std::sync::Arc;

use tauri::{AppHandle, RunEvent, Runtime};

use crate::tray::native::{close_tray, last_window_closed, resident};
use crate::tray::resident::Resident;

pub(crate) fn on_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    match event {
        // Only Quit ends the app, and it gives a code.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            last_window_closed(app);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            crate::tray::native::open_main(app);
        }
        RunEvent::Exit => {
            if let Some(resident) = resident(app) {
                resident.end_now();
            }
            close_tray();
        }
        _ => {}
    }
}

/// Windows sends the end of the session through the event loop, so nothing is needed there.
#[cfg(windows)]
pub(crate) fn listen(_resident: &Arc<Resident>) {}

/// The Dock's Quit, Command-Q and the end of the session all ask this first.
#[cfg(target_os = "macos")]
pub(crate) fn listen(resident: &Arc<Resident>) {
    let quit = resident.quit.clone();
    let asked = draftyak_sidecar_platform::session::on_terminate(move || {
        let guarded = quit.guards();
        if guarded {
            quit.ask();
        }
        !guarded
    });
    if asked.is_err() {
        crate::tray::native::log("QUIT_GUARD_UNAVAILABLE");
    }
}

/// logind waits a few seconds for DraftYak before it shuts the computer down. Asking it for that
/// takes a call that may wait.
#[cfg(target_os = "linux")]
pub(crate) fn listen(resident: &Arc<Resident>) {
    use crate::shutdown::SESSION_DRAIN;
    use crate::tray::native::log;

    const UNAVAILABLE: &str = "SHUTDOWN_DELAY_UNAVAILABLE";
    let quit = resident.quit.clone();
    let spawned = std::thread::Builder::new()
        .name("shutdown".into())
        .spawn(move || {
            let begins = move || quit.end(SESSION_DRAIN);
            if draftyak_sidecar_platform::session::on_shutdown(
                "DraftYak",
                "Finishing what is being sent",
                begins,
            )
            .is_err()
            {
                log(UNAVAILABLE);
            }
        });
    if spawned.is_err() {
        log(UNAVAILABLE);
    }
}
