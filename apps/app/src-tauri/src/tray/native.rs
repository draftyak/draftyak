//! The tray icon with its menu, and the start of everything that stays when the windows close.

use std::error::Error;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use super::desk::TrayMenu;
use super::hub::HubLink;
use super::resident::{Resident, System};
use super::view::View;
use crate::autostart::native::for_profile;
use crate::power::native::SystemPower;
use crate::profile::ProfileChoice;
use crate::quit::native::Screen;
use crate::quit::site::Site;
use crate::shell;
use crate::shutdown::native::listen;
use crate::window_security::MAIN_LABEL;

pub(crate) const ID: &str = "draftyak";
pub(crate) const OPEN: &str = "tray.open";
pub(crate) const PAUSE: &str = "tray.pause";
const PAIR: &str = "tray.pair";
pub(crate) const AUTOSTART: &str = "tray.autostart";
pub(crate) const QUIT: &str = "tray.quit";

const TRAY_UNAVAILABLE: &str = "TRAY_UNAVAILABLE";
const MAIN_WINDOW_UNAVAILABLE: &str = "MAIN_WINDOW_UNAVAILABLE";
const WORK_UNAVAILABLE: &str = "WORK_UNAVAILABLE";

/// At sign-in a panel may come up after DraftYak.
const PANEL_SECONDS: u32 = 20;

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
    // Without its library the Linux tray panics instead of failing.
    let menu = catch_unwind(AssertUnwindSafe(|| SystemTray::open(app)));
    let menu: Option<Box<dyn TrayMenu>> = match menu {
        Ok(Ok(tray)) => Some(Box::new(tray)),
        _ => {
            log(TRAY_UNAVAILABLE);
            None
        }
    };
    let system = System {
        menu,
        screen: Box::new(Screen::new(app.clone(), site)),
        power: Box::new(SystemPower),
        autostart: for_profile(app, choice)?,
        log: Arc::new(log),
    };
    let resident = Arc::new(Resident::start(hub, system)?);
    app.manage(resident.clone());
    listen(&resident);
    // A quiet start opened no window.
    if app.get_webview_window(MAIN_LABEL).is_none() {
        if resident.has_tray {
            later(app, stay_in_tray);
        } else {
            shell::open_main(app)?;
        }
    }
    Ok(resident)
}

pub(crate) fn resident<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<Resident>> {
    app.try_state::<Arc<Resident>>()
        .map(|resident| resident.inner().clone())
}

/// Runs beside the event loop, whose handlers must neither wait nor build a window. Answers whether
/// it began.
fn later<R: Runtime>(app: &AppHandle<R>, work: fn(&AppHandle<R>)) -> bool {
    let app = app.clone();
    let spawned = thread::Builder::new()
        .name("window".into())
        .spawn(move || work(&app));
    if spawned.is_err() {
        log(WORK_UNAVAILABLE);
    }
    spawned.is_ok()
}

pub(crate) fn open_main<R: Runtime>(app: &AppHandle<R>) -> bool {
    later(app, open_main_now)
}

fn open_main_now<R: Runtime>(app: &AppHandle<R>) {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(PoisonError::into_inner);
    let opened = match app.get_webview_window(MAIN_LABEL) {
        Some(window) => window
            .unminimize()
            .and_then(|()| window.show())
            .and_then(|()| window.set_focus()),
        None => shell::open_main(app).map(drop),
    };
    if opened.is_err() {
        log(MAIN_WINDOW_UNAVAILABLE);
    }
}

/// Whether the tray can bring the app back. A Linux desktop may show no tray icons, and its panel can
/// come and go, so this asks each time; it may wait for the answer.
fn tray_shows<R: Runtime>(app: &AppHandle<R>) -> bool {
    let has_tray = resident(app).is_some_and(|resident| resident.has_tray);
    #[cfg(target_os = "linux")]
    return has_tray && draftyak_sidecar_platform::session::tray_host();
    #[cfg(not(target_os = "linux"))]
    has_tray
}

fn stay_in_tray<R: Runtime>(app: &AppHandle<R>) {
    for _ in 0..PANEL_SECONDS {
        if tray_shows(app) {
            return;
        }
        thread::sleep(Duration::from_secs(1));
    }
    open_main_now(app);
}

/// Opens the main window where nothing else would lead back to the app.
pub(crate) fn keep_reachable<R: Runtime>(app: &AppHandle<R>) {
    if app.get_webview_window(MAIN_LABEL).is_none() && !tray_shows(app) {
        open_main_now(app);
    }
}

/// With a tray the app goes on. Without one its last window was the only way in, so closing that asks
/// to quit.
pub(crate) fn last_window_closed<R: Runtime>(app: &AppHandle<R>) {
    later(app, |app| {
        if !tray_shows(app)
            && let Some(resident) = resident(app)
        {
            resident.quit.ask();
        }
    });
}

struct Items<R: Runtime> {
    status: MenuItem<R>,
    approvals: MenuItem<R>,
    next: MenuItem<R>,
    pause: MenuItem<R>,
    autostart: CheckMenuItem<R>,
}

pub(crate) struct SystemTray<R: Runtime> {
    app: AppHandle<R>,
    items: Arc<Items<R>>,
}

impl<R: Runtime> SystemTray<R> {
    fn open(app: &AppHandle<R>) -> tauri::Result<Self> {
        let line = |id| MenuItem::with_id(app, id, "", false, None::<&str>);
        let button = |id, text| MenuItem::with_id(app, id, text, true, None::<&str>);
        let items = Items {
            status: line("tray.status")?,
            approvals: line("tray.approvals")?,
            next: line("tray.next")?,
            pause: line(PAUSE)?,
            autostart: CheckMenuItem::with_id(app, AUTOSTART, "", false, false, None::<&str>)?,
        };
        let separator = || PredefinedMenuItem::separator(app);
        let menu = Menu::with_items(
            app,
            &[
                &items.status,
                &items.approvals,
                &items.next,
                &separator()?,
                &button(OPEN, "Open DraftYak")?,
                &items.pause,
                // Nothing in the app can open a pairing window yet.
                &MenuItem::with_id(app, PAIR, "Pair a device", false, None::<&str>)?,
                &separator()?,
                &items.autostart,
                &separator()?,
                &button(QUIT, "Quit DraftYak")?,
            ],
        )?;
        let mut tray = TrayIconBuilder::with_id(ID)
            .menu(&menu)
            .tooltip("DraftYak")
            .show_menu_on_left_click(cfg!(not(windows)))
            .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
            .on_tray_icon_event(|tray, event| on_icon(tray.app_handle(), &event));
        if let Some(icon) = app.default_window_icon() {
            tray = tray.icon(icon.clone());
        }
        tray.build(app)?;
        Ok(Self {
            app: app.clone(),
            items: Arc::new(items),
        })
    }
}

impl<R: Runtime> TrayMenu for SystemTray<R> {
    /// All in one task of the event loop, so an open menu never shows half of a change.
    fn show(&mut self, view: &View) {
        let (app, items, view) = (self.app.clone(), self.items.clone(), view.clone());
        let _ = self.app.run_on_main_thread(move || {
            let _ = items.show(&app, &view);
        });
    }
}

impl<R: Runtime> Items<R> {
    fn show(&self, app: &AppHandle<R>, view: &View) -> tauri::Result<()> {
        // A single `&` would mark the next letter as a shortcut.
        let plain = |text: &str| text.replace('&', "&&");
        self.status.set_text(view.status)?;
        self.approvals.set_text(plain(&view.approvals))?;
        self.next.set_text(plain(&view.next))?;
        self.pause.set_text(view.pause.text())?;
        self.pause.set_enabled(view.pause.enabled())?;
        self.autostart.set_text(view.autostart.text)?;
        self.autostart.set_enabled(view.autostart.enabled)?;
        self.autostart.set_checked(view.autostart.on)?;
        match app.tray_by_id(ID) {
            Some(tray) => tray.set_tooltip(Some(&view.tooltip)),
            None => Ok(()),
        }
    }
}

pub(crate) fn on_menu<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(resident) = resident(app) else {
        return;
    };
    match id {
        OPEN => {
            open_main(app);
        }
        PAUSE => resident.desk.change_pause(),
        AUTOSTART => resident.desk.change_autostart(),
        QUIT => resident.quit.ask(),
        _ => {}
    }
}

/// Any click reads the hub again, so the menu it opens is up to date. On Windows a left click opens the
/// app and a right one the menu.
fn on_icon<R: Runtime>(app: &AppHandle<R>, event: &TrayIconEvent) {
    let TrayIconEvent::Click {
        button,
        button_state,
        ..
    } = event
    else {
        return;
    };
    match (button, button_state) {
        (MouseButton::Left, MouseButtonState::Up) if cfg!(windows) => {
            open_main(app);
        }
        (_, MouseButtonState::Down) => {
            if let Some(resident) = resident(app) {
                resident.desk.refresh();
            }
        }
        _ => {}
    }
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
mod engine_tests;
