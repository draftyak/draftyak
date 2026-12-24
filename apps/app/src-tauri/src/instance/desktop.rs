//! Lets further starts of the app reach the window of this one.

use std::sync::{Mutex, PoisonError};

use draftyak_native_profile_resource::{InstanceListener, NativeProfileOwner};
use tauri::{AppHandle, Manager, RunEvent, Runtime};

#[cfg(target_os = "macos")]
use super::PairingLink;
use super::{LaunchRequest, PendingLink};
use crate::shell;
use crate::window_security::MAIN_LABEL;

struct Listener(Mutex<Option<InstanceListener>>);

/// Keeps this start's own request and listens for the requests of further starts.
pub(crate) fn listen<R: Runtime>(
    app: &AppHandle<R>,
    owner: &NativeProfileOwner,
    request: LaunchRequest,
) {
    let pending = PendingLink::default();
    if let LaunchRequest::Pair(link) = request {
        pending.put(link);
    }
    app.manage(pending);
    let handle = app.clone();
    let accept = move |message: &[u8]| {
        LaunchRequest::decode(message).is_ok_and(|request| open(&handle, request))
    };
    // Without a listener this app still works. A further start then reports the profile in use.
    let listener = owner
        .instance_address()
        .and_then(|address| address.listen(accept).ok());
    app.manage(Listener(Mutex::new(listener)));
}

/// From here on a further start waits for this app to quit and then takes the profile itself.
pub(crate) fn stop_listening<R: Runtime>(app: &AppHandle<R>) {
    if let Some(listener) = app.try_state::<Listener>() {
        let listener = listener
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        drop(listener);
    }
}

fn open<R: Runtime>(app: &AppHandle<R>, request: LaunchRequest) -> bool {
    if let LaunchRequest::Pair(link) = request {
        app.state::<PendingLink>().put(link);
    }
    let handle = app.clone();
    app.run_on_main_thread(move || show_main(&handle)).is_ok()
}

fn show_main<R: Runtime>(app: &AppHandle<R>) {
    let window = match app.get_webview_window(MAIN_LABEL) {
        Some(window) => Ok(window),
        None => shell::open_main(app),
    };
    if let Ok(window) = window {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub(crate) fn on_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    match event {
        // macOS hands links to the running app itself, also the one that started it.
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for link in urls
                .iter()
                .filter_map(|url| PairingLink::parse(url.as_str()).ok())
            {
                open(app, LaunchRequest::Pair(link));
            }
        }
        RunEvent::Exit => stop_listening(app),
        _ => {}
    }
}
