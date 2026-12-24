//! Ties the bundled hub to the app: one hub at most, and a quit waits for its drain.

use std::io;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};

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
    /// The thread that waits for the hub and then ends the app.
    Draining(JoinHandle<()>),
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
        State::On(_) | State::Draining(_) => return Err("SIDECAR_ALREADY_RUNNING"),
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
            match std::mem::take(&mut *state) {
                State::Off => {}
                State::Draining(worker) => {
                    api.prevent_exit();
                    *state = State::Draining(worker);
                }
                State::On(supervisor) => {
                    api.prevent_exit();
                    if let Ok(worker) = drain(app, supervisor, *code) {
                        *state = State::Draining(worker);
                    } else {
                        // The supervisor is gone with the thread, and that ended the hub.
                        drop(state);
                        app.exit(*code);
                    }
                }
            }
        }
        // The app doesn't outlive this, so it waits here. A session that ends asks nobody first.
        RunEvent::Exit => {
            let state = std::mem::take(&mut *app.state::<Hub>().lock());
            match state {
                State::Off => {}
                State::On(supervisor) => {
                    supervisor.stop(Policy::default().stop_within);
                }
                State::Draining(worker) => {
                    let _ = worker.join();
                }
            }
        }
        _ => {}
    }
}

// Runs beside the event loop, so the windows stay responsive until the app exits.
fn drain<R: Runtime>(
    app: &AppHandle<R>,
    supervisor: HubSupervisor,
    code: i32,
) -> io::Result<JoinHandle<()>> {
    instance::desktop::stop_listening(app);
    let quitting = app.clone();
    thread::Builder::new()
        .name("hub-drain".into())
        .spawn(move || {
            supervisor.stop(Policy::default().stop_within);
            let state = std::mem::take(&mut *quitting.state::<Hub>().lock());
            // Off when the app is ending already and only waits for this thread.
            if matches!(state, State::Draining(_)) {
                quitting.exit(code);
            }
        })
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
#[path = "desktop/native_engine_tests.rs"]
mod native_engine_tests;
