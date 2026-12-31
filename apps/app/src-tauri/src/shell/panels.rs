//! The approval window on screen, and the two commands of its page.

use std::{
    collections::BTreeMap,
    sync::{Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Deserializer, de::Error};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WindowEvent};
use zeroize::Zeroizing;

use super::{confined_window, screens};
use crate::{
    approval::{
        desk::{After, Desk, PANEL_BUSY},
        panel::{Panel, Press},
        render::page::DOCUMENT,
        secret,
        time::Clock,
    },
    window_security::{self, TRUSTED_LABEL},
};

pub(super) const APPROVAL_WINDOW_UNAVAILABLE: &str = "APPROVAL_WINDOW_UNAVAILABLE";
/// As wide as the page's text gets, and smaller than the main window behind it.
const SIZE: (f64, f64) = (800.0, 700.0);
const GONE_WAIT: Duration = Duration::from_secs(5);
const LOOK_AGAIN: Duration = Duration::from_millis(20);

pub(super) fn desk<R: Runtime>(app: &AppHandle<R>) -> Desk {
    app.state::<Desk>().inner().clone()
}

/// One change of the window at a time. The event loop never takes this turn.
fn turn() -> MutexGuard<'static, ()> {
    static ONE: Mutex<()> = Mutex::new(());
    ONE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Puts `panel` in the approval window, brings that to the front and waits until it is there. A press
/// that is still running keeps its window, and so does a form that asks for a key: then `panel` is
/// closed and the answer is `PANEL_BUSY`. Any other form gives way, and the desk marks the one that
/// comes. Not from a synchronous command or an event handler, because building a window there hangs
/// on Windows, and from async code only through `spawn_blocking`.
pub fn open_panel<R: Runtime>(
    app: &AppHandle<R>,
    panel: Box<dyn Panel>,
) -> Result<(), &'static str> {
    present(app, panel, offer)
}

/// What [`open_panel`] does on the desk.
pub(super) fn offer(desk: &Desk, mut panel: Box<dyn Panel>) -> Result<u64, &'static str> {
    if desk
        .shown()
        .is_some_and(|(_, form)| secret::is_asked_for(&form))
    {
        panel.closed();
        return Err(PANEL_BUSY);
    }
    desk.offer(panel)
}

/// Like [`open_panel`], but only while nothing else is open.
pub fn open_panel_if_free<R: Runtime>(
    app: &AppHandle<R>,
    panel: Box<dyn Panel>,
) -> Result<(), &'static str> {
    present(app, panel, Desk::open_if_free)
}

/// `place` puts the panel on the desk or refuses it, in this change's own turn.
pub(super) fn present<R: Runtime>(
    app: &AppHandle<R>,
    panel: Box<dyn Panel>,
    place: impl FnOnce(&Desk, Box<dyn Panel>) -> Result<u64, &'static str>,
) -> Result<(), &'static str> {
    let _turn = turn();
    let desk = desk(app);
    let existing = desk
        .has_window()
        .then(|| app.get_webview_window(TRUSTED_LABEL))
        .flatten();
    let number = if existing.is_none() {
        wait_until_gone(app);
        Some(desk.enter())
    } else {
        None
    };
    if let Err(refusal) = place(&desk, panel) {
        // What is still open there lost its window.
        if let Some(number) = number {
            desk.leave(number);
        }
        return Err(refusal);
    }
    let shown = match (existing, number) {
        (Some(window), _) => bring_to_front(&window),
        (None, Some(number)) => build(app, number).map(drop),
        (None, None) => Ok(()),
    };
    if shown.is_err() || attend(app).is_err() {
        desk.clear();
        return Err(APPROVAL_WINDOW_UNAVAILABLE);
    }
    Ok(())
}

fn bring_to_front<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<()> {
    window.navigate(trusted_document())?;
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

/// The label of a window that was closed is free only once that is gone.
fn wait_until_gone<R: Runtime>(app: &AppHandle<R>) {
    let by = Instant::now() + GONE_WAIT;
    while app.get_webview_window(TRUSTED_LABEL).is_some() && Instant::now() < by {
        thread::sleep(LOOK_AGAIN);
    }
}

fn trusted_document() -> Url {
    format!("{}{DOCUMENT}", window_security::trusted_origin())
        .parse()
        .expect("fixed trusted document URL")
}

/// The approval window without a form. Only native code opens it, and it has the two commands of
/// this module and no others.
pub fn open_trusted<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    build(app, desk(app).enter())
}

fn build<R: Runtime>(app: &AppHandle<R>, number: u64) -> tauri::Result<WebviewWindow<R>> {
    let kept = app.path().app_cache_dir()?.join("webview/approval");
    let document = WebviewUrl::External(trusted_document());
    let mut window = confined_window(app, TRUSTED_LABEL, document, SIZE)
        .title("DraftYak approval")
        .incognito(true)
        .data_directory(window_security::private_directory(kept, number));
    if let Some((x, y)) = screens::beside_main(app) {
        window = window.position(x, y);
    }
    let window = window.build()?;
    let desk = desk(app);
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            desk.leave(number);
        }
    });
    screens::hold(&window, SIZE);
    Ok(window)
}

/// Asks the open panel again when it is due, on one thread for as long as something is open.
fn attend<R: Runtime>(app: &AppHandle<R>) -> std::io::Result<()> {
    let Some(rounds) = desk(app).attend() else {
        return Ok(());
    };
    let app = app.clone();
    thread::Builder::new()
        .name("approval".into())
        .spawn(move || {
            for after in rounds {
                if after == After::Close {
                    close_empty(&app);
                }
            }
        })
        .map(drop)
}

/// Closes the window, unless something else was opened in it meanwhile.
fn close_empty<R: Runtime>(app: &AppHandle<R>) {
    let _turn = turn();
    if desk(app).leave_empty()
        && let Some(window) = app.get_webview_window(TRUSTED_LABEL)
    {
        let _ = window.destroy();
    }
}

fn require_approval<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "PANEL_UNAVAILABLE")?;
    if window.label() == TRUSTED_LABEL && window_security::may_navigate(TRUSTED_LABEL, &url) {
        Ok(())
    } else {
        Err("PANEL_FORBIDDEN")
    }
}

/// Typed text, wiped when it is dropped.
struct Text(Zeroizing<String>);

impl<'de> Deserialize<'de> for Text {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(|text| Self(Zeroizing::new(text)))
    }
}

/// What was typed, by name. It may be a PIN, so an error doesn't repeat any of it.
pub(super) struct Typed(BTreeMap<String, Text>);

impl<'de> Deserialize<'de> for Typed {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        BTreeMap::deserialize(deserializer)
            .map(Self)
            .map_err(|_| D::Error::custom("only text can be typed"))
    }
}

/// Ends with the press. What came of it is in the next form.
#[tauri::command]
pub(super) async fn panel_press<R: Runtime>(
    window: WebviewWindow<R>,
    serial: u64,
    action: String,
    typed: Typed,
    checks: BTreeMap<String, bool>,
) -> Result<(), &'static str> {
    require_approval(&window)?;
    let typed = typed
        .0
        .into_iter()
        .map(|(name, text)| (name, text.0))
        .collect();
    let press = Press {
        action,
        typed,
        checks,
    };
    let app = window.app_handle().clone();
    let pressed = desk(&app).press(serial, press, &Clock::system())?;
    if pressed.run().await? == After::Close {
        close_empty(&app);
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn panel_close<R: Runtime>(
    window: WebviewWindow<R>,
    serial: u64,
) -> Result<(), &'static str> {
    require_approval(&window)?;
    let app = window.app_handle().clone();
    desk(&app).close(serial)?;
    close_empty(&app);
    Ok(())
}
