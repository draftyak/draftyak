//! The icon with its menu. Both belong to the event loop's thread: they are made there, change there
//! and stay there.

use std::cell::RefCell;
use std::error::Error;

use tauri::image::Image;
use tauri::{AppHandle, Runtime};
use tray_icon::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

use super::{open_main, open_pairing, resident};
use crate::tray::desk::TrayMenu;
use crate::tray::view::View;

pub(super) const OPEN: &str = "tray.open";
const PAUSE: &str = "tray.pause";
const PAIR: &str = "tray.pair";
const AUTOSTART: &str = "tray.autostart";
pub(super) const QUIT: &str = "tray.quit";

thread_local! {
    static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
}

pub(super) struct Tray {
    pub(super) icon: TrayIcon,
    status: MenuItem,
    approvals: MenuItem,
    pub(super) next: MenuItem,
    pub(super) pause: MenuItem,
    pair: MenuItem,
    pub(super) autostart: CheckMenuItem,
}

/// Puts the icon up and answers it. Called once, on the event loop's thread.
pub(super) fn open<R: Runtime>(app: &AppHandle<R>) -> Result<Box<dyn TrayMenu>, Box<dyn Error>> {
    TRAY.set(Some(Tray::new(app.default_window_icon())?));
    app.on_menu_event(|app, event| on_menu(app, event.id().as_ref()));
    let clicked = app.clone();
    TrayIconEvent::set_event_handler(Some(move |event| on_icon(&clicked, &event)));
    Ok(Box::new(SystemTray(app.clone())))
}

/// Windows goes on showing the icon of a process that ends without this.
pub(super) fn close() {
    TRAY.take();
}

pub(super) fn with<T>(look: impl FnOnce(&Tray) -> T) -> Option<T> {
    TRAY.with_borrow(|tray| tray.as_ref().map(look))
}

struct SystemTray<R: Runtime>(AppHandle<R>);

impl<R: Runtime> TrayMenu for SystemTray<R> {
    /// All in one task of the event loop, so an open menu never shows half of a change.
    fn show(&mut self, view: &View) {
        let (app, view) = (self.0.clone(), view.clone());
        let _ = self.0.run_on_main_thread(move || {
            // A busy shell can miss a new icon, and the tray package doesn't report that.
            if with(|tray| tray.show(&view)) == Some(false)
                && let Ok(again) = Tray::new(app.default_window_icon())
            {
                again.show(&view);
                TRAY.set(Some(again));
            }
        });
    }
}

impl Tray {
    fn new(image: Option<&Image<'_>>) -> Result<Self, Box<dyn Error>> {
        let line = |id| MenuItem::with_id(id, "", false, None);
        let button = |id, text| MenuItem::with_id(id, text, true, None);
        let (status, approvals, next) = (
            line("tray.status"),
            line("tray.approvals"),
            line("tray.next"),
        );
        let pause = line(PAUSE);
        let pair = MenuItem::with_id(PAIR, "Pair a device", false, None);
        let autostart = CheckMenuItem::with_id(AUTOSTART, "", false, false, None);
        let separator = PredefinedMenuItem::separator;
        let menu = Menu::with_items(&[
            &status,
            &approvals,
            &next,
            &separator(),
            &button(OPEN, "Open DraftYak"),
            &pause,
            &pair,
            &separator(),
            &autostart,
            &separator(),
            &button(QUIT, "Quit DraftYak"),
        ])?;
        let mut icon = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip("DraftYak")
            .with_menu_on_left_click(cfg!(not(windows)));
        if let Some(image) = image {
            let pixels = image.rgba().to_vec();
            icon = icon.with_icon(Icon::from_rgba(pixels, image.width(), image.height())?);
        }
        Ok(Self {
            icon: icon.build()?,
            status,
            approvals,
            next,
            pause,
            pair,
            autostart,
        })
    }

    /// Answers whether the shell has the icon.
    fn show(&self, view: &View) -> bool {
        // A single `&` would mark the next letter as a shortcut.
        let plain = |text: &str| text.replace('&', "&&");
        self.status.set_text(view.status);
        self.approvals.set_text(plain(&view.approvals));
        self.next.set_text(plain(&view.next));
        self.pause.set_text(view.pause.text());
        self.pause.set_enabled(view.pause.enabled());
        self.pair.set_enabled(view.pair);
        self.autostart.set_text(view.autostart.text);
        self.autostart.set_enabled(view.autostart.enabled);
        self.autostart.set_checked(view.autostart.on);
        self.icon.set_tooltip(Some(&view.tooltip)).is_ok()
    }
}

pub(super) fn on_menu<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(resident) = resident(app) else {
        return;
    };
    match id {
        OPEN => {
            open_main(app);
        }
        PAUSE => resident.desk.change_pause(),
        PAIR => open_pairing(app),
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
