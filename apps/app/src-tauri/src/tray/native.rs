//! The tray icon with its menu, and the start of everything that stays when the windows close.

#[cfg(any(windows, target_os = "macos"))]
mod icon;

use std::error::Error;
use std::sync::{Arc, PoisonError};
use std::thread;

use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

use super::desk::TrayMenu;
use super::hub::HubLink;
use super::resident::{Resident, System};
use crate::autostart::native::for_profile;
use crate::instance::desktop::stop_listening;
use crate::pairing::native::ask_now;
use crate::power::native::SystemPower;
use crate::profile::ProfileChoice;
use crate::quit::native::Screen;
use crate::quit::site::Site;
use crate::shell::{self, OpeningMain};
use crate::shutdown::native::listen;
use crate::window_security::MAIN_LABEL;

const TRAY_UNAVAILABLE: &str = "TRAY_UNAVAILABLE";
const MAIN_WINDOW_UNAVAILABLE: &str = "MAIN_WINDOW_UNAVAILABLE";
const WORK_UNAVAILABLE: &str = "WORK_UNAVAILABLE";

pub(crate) fn log(code: &'static str) {
    eprintln!("{code}");
}

/// Starts the tray, Quit, keep-awake and autostart around `hub`. Runs once, when the event loop is
/// ready.
pub(crate) fn start<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
    hub: Arc<dyn HubLink>,
    site: Arc<Site>,
) -> Result<Arc<Resident>, Box<dyn Error>> {
    let (closing, woken) = (app.clone(), app.clone());
    let system = System {
        menu: tray(app),
        screen: Box::new(Screen::new(app.clone(), site)),
        power: Box::new(SystemPower),
        autostart: for_profile(app, choice)?,
        log: Arc::new(log),
        closing: Box::new(move || stop_listening(&closing)),
        woken: Box::new(move || ask_now(&woken)),
    };
    let resident = Arc::new(Resident::start(hub, system)?);
    app.manage(resident.clone());
    listen(&resident);
    // A quiet start opened no window.
    if !resident.has_tray {
        shell::open_main_once(app)?;
    }
    Ok(resident)
}

#[cfg(any(windows, target_os = "macos"))]
fn tray<R: Runtime>(app: &AppHandle<R>) -> Option<Box<dyn TrayMenu>> {
    icon::open(app).map_err(|_| log(TRAY_UNAVAILABLE)).ok()
}

/// DraftYak has no icon for the panels of a Linux desktop, so its windows are the only way in there.
#[cfg(target_os = "linux")]
fn tray<R: Runtime>(_app: &AppHandle<R>) -> Option<Box<dyn TrayMenu>> {
    log(TRAY_UNAVAILABLE);
    None
}

/// The last step before the process ends, on the event loop's thread.
pub(crate) fn close_tray() {
    #[cfg(any(windows, target_os = "macos"))]
    icon::close();
}

pub(crate) fn resident<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<Resident>> {
    app.try_state::<Arc<Resident>>()
        .map(|resident| resident.inner().clone())
}

/// Opens the main window beside the event loop, whose handlers must neither wait nor build a window.
/// Answers whether that began.
pub(crate) fn open_main<R: Runtime>(app: &AppHandle<R>) -> bool {
    open_main_then(app, |_| ())
}

/// Like [`open_main`]. `then` runs after it on the same thread, so a window that it opens ends up
/// in front.
pub(crate) fn open_main_then<R: Runtime>(
    app: &AppHandle<R>,
    then: impl FnOnce(&AppHandle<R>) + Send + 'static,
) -> bool {
    beside(app, move |app| {
        open_main_now(app);
        then(app);
    })
}

/// "Pair a device": the PIN and the hub's code in the approval window. While something else keeps
/// that window, the click brings it to the front.
#[cfg(any(windows, target_os = "macos", all(test, feature = "desktop-tests")))]
pub(crate) fn open_pairing<R: Runtime>(app: &AppHandle<R>) {
    use crate::{approval::desk::PANEL_BUSY, pairing_hub, window_security::TRUSTED_LABEL};

    beside(app, |app| {
        if let Err(code) = pairing_hub::open(app) {
            log(code);
            if code == PANEL_BUSY
                && let Some(window) = app.get_webview_window(TRUSTED_LABEL)
            {
                let _ = raise(&window);
            }
        }
    });
}

/// Whether `work` began on a thread of its own.
fn beside<R: Runtime>(
    app: &AppHandle<R>,
    work: impl FnOnce(&AppHandle<R>) + Send + 'static,
) -> bool {
    let app = app.clone();
    let spawned = thread::Builder::new()
        .name("window".into())
        .spawn(move || work(&app));
    if spawned.is_err() {
        log(WORK_UNAVAILABLE);
    }
    spawned.is_ok()
}

/// Not on the event loop's thread: building a window there would wait for itself.
fn open_main_now<R: Runtime>(app: &AppHandle<R>) {
    let opening = app.state::<OpeningMain>();
    let _opening = opening.0.lock().unwrap_or_else(PoisonError::into_inner);
    let opened = match app.get_webview_window(MAIN_LABEL) {
        Some(window) => raise(&window),
        None => shell::open_main(app).map(drop),
    };
    if opened.is_err() {
        log(MAIN_WINDOW_UNAVAILABLE);
    }
}

fn raise<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

fn has_tray<R: Runtime>(app: &AppHandle<R>) -> bool {
    resident(app).is_some_and(|resident| resident.has_tray)
}

/// Opens the main window where nothing else would lead back to the app.
pub(crate) fn keep_reachable<R: Runtime>(app: &AppHandle<R>) {
    if !has_tray(app) && app.get_webview_window(MAIN_LABEL).is_none() {
        open_main_now(app);
    }
}

/// With a tray the app goes on. Without one its last window was the only way in, so closing that asks
/// to quit.
pub(crate) fn last_window_closed<R: Runtime>(app: &AppHandle<R>) {
    if let Some(resident) = resident(app)
        && !resident.has_tray
    {
        resident.quit.ask();
    }
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
mod engine_tests;
