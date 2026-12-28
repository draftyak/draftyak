//! Lets further starts of the app reach the window of this one.

use std::sync::{Mutex, PoisonError};

use draftyak_native_profile_resource::{InstanceListener, NativeProfileOwner};
use tauri::{AppHandle, Manager, RunEvent, Runtime};

#[cfg(target_os = "macos")]
use super::PairingLink;
use super::{LaunchRequest, PendingLink};
use crate::pairing::native::{ask_now, take_link};
use crate::shutdown::DRAIN;
use crate::tray::native::{open_main, open_main_then, resident};

struct Listener(Mutex<Option<InstanceListener>>);

/// Keeps the link that this start came with.
pub(crate) fn keep<R: Runtime>(app: &AppHandle<R>, request: LaunchRequest) {
    let pending = PendingLink::default();
    if let LaunchRequest::Pair(link) = request {
        pending.put(link);
    }
    app.manage(pending);
}

/// Takes the requests of further starts from now on. Until then those wait and ask again.
pub(crate) fn listen<R: Runtime>(app: &AppHandle<R>, owner: &NativeProfileOwner) {
    let handle = app.clone();
    let accept = move |message: &[u8]| {
        LaunchRequest::decode(message).is_ok_and(|request| serve(&handle, request))
    };
    // Without a listener this app still works. A further start then reports the profile in use.
    let listener = owner
        .instance_address()
        .and_then(|address| address.listen(accept).ok());
    app.manage(Listener(Mutex::new(listener)));
}

/// From here on a further start waits for this app to quit and then takes the profile itself. It
/// returns at once, because the hub's own end is still to come.
pub(crate) fn stop_listening<R: Runtime>(app: &AppHandle<R>) {
    if let Some(listener) = app.try_state::<Listener>()
        && let Some(listener) = &*listener.0.lock().unwrap_or_else(PoisonError::into_inner)
    {
        listener.stop();
    }
}

/// Whoever takes the profile next listens at the same place, so this comes before letting go of it.
fn close<R: Runtime>(app: &AppHandle<R>) {
    if let Some(listener) = app.try_state::<Listener>() {
        let listener = listener
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        drop(listener);
    }
}

/// Answers at once, because the further start waits only briefly.
pub(crate) fn serve<R: Runtime>(app: &AppHandle<R>, request: LaunchRequest) -> bool {
    match request {
        LaunchRequest::Show => {
            ask_now(app);
            open_main(app)
        }
        LaunchRequest::Pair(link) => {
            ask_now(app);
            app.state::<PendingLink>().put(link);
            open_main_then(app, take_link)
        }
        LaunchRequest::Quiet => true,
        LaunchRequest::Close => resident(app)
            .inspect(|resident| resident.quit.end(DRAIN))
            .is_some(),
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
                serve(app, LaunchRequest::Pair(link));
            }
        }
        RunEvent::Exit => close(app),
        _ => {}
    }
}

#[cfg(all(test, feature = "desktop-tests"))]
#[path = "desktop/tests.rs"]
mod tests;
