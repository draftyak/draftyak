//! Ties the bundled hub to the app: one hub at most, and a quit waits for its drain.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;

use tauri::{AppHandle, Manager, RESTART_EXIT_CODE, RunEvent, Runtime};

use super::{HubStatus, HubSupervisor, Policy, StartMaterial};
use crate::hub_child::HubLaunch;
use crate::{instance, native_profile};

#[derive(Default)]
pub struct Hub(Mutex<State>);

#[derive(Default)]
enum State {
    #[default]
    Off,
    On(HubSupervisor),
    Draining,
}

impl Hub {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Starts the bundled hub on the profile that this app holds. The two callbacks are the ones of
/// [`HubSupervisor::start`].
pub fn start<R: Runtime>(
    app: &AppHandle<R>,
    material: impl StartMaterial,
    on_change: impl FnMut(HubStatus) + Send + 'static,
    on_keep_awake: impl FnMut(Option<u64>) + Send + 'static,
) -> Result<(), &'static str> {
    let hub = app.state::<Hub>();
    let mut state = hub.lock();
    match &*state {
        State::Off => {}
        // This one gave up earlier.
        State::On(supervisor) if !supervisor.is_active() => {}
        State::On(_) | State::Draining => return Err("SIDECAR_ALREADY_RUNNING"),
    }
    let data = native_profile::desktop::data_directory(app).ok_or("SIDECAR_PROFILE_UNAVAILABLE")?;
    let resources = app
        .path()
        .resource_dir()
        .map_err(|_| "SIDECAR_FILES_UNAVAILABLE")?;
    let launch = HubLaunch::bundled(&resources, &data, std::env::vars_os())
        .map_err(|_| "SIDECAR_FILES_UNAVAILABLE")?;
    let supervisor = HubSupervisor::start(
        launch,
        material,
        Policy::default(),
        on_change,
        on_keep_awake,
    )
    .map_err(|_| "SIDECAR_START_FAILED")?;
    *state = State::On(supervisor);
    Ok(())
}

/// Tells the hub that the computer woke up.
pub fn resumed<R: Runtime>(app: &AppHandle<R>) {
    if let State::On(supervisor) = &*app.state::<Hub>().lock() {
        supervisor.resumed();
    }
}

pub(crate) fn on_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    match event {
        // A restart can't be held back, so its hub drains on the exit below. Without a code only the
        // last window closed, and the hub goes on.
        RunEvent::ExitRequested {
            code: Some(code),
            api,
            ..
        } if *code != RESTART_EXIT_CODE => {
            let hub = app.state::<Hub>();
            let mut state = hub.lock();
            match std::mem::replace(&mut *state, State::Draining) {
                State::Off => *state = State::Off,
                State::Draining => api.prevent_exit(),
                State::On(supervisor) => {
                    api.prevent_exit();
                    drop(state);
                    drain(app, supervisor, *code);
                }
            }
        }
        RunEvent::Exit => {
            let state = std::mem::take(&mut *app.state::<Hub>().lock());
            if let State::On(supervisor) = state {
                supervisor.stop(Policy::default().stop_within);
            }
        }
        _ => {}
    }
}

// Runs beside the event loop, so the windows stay responsive until the app exits.
fn drain<R: Runtime>(app: &AppHandle<R>, supervisor: HubSupervisor, code: i32) {
    instance::desktop::stop_listening(app);
    let quitting = app.clone();
    let worker = thread::Builder::new()
        .name("hub-drain".into())
        .spawn(move || {
            supervisor.stop(Policy::default().stop_within);
            exit(&quitting, code);
        });
    // Without the thread its supervisor is gone too, and that ended the hub.
    if worker.is_err() {
        exit(app, code);
    }
}

fn exit<R: Runtime>(app: &AppHandle<R>, code: i32) {
    *app.state::<Hub>().lock() = State::Off;
    app.exit(code);
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
#[path = "desktop/native_engine_tests.rs"]
mod native_engine_tests;
