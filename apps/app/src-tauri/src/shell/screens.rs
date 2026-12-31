//! Which screen a window opens on, and how large it may be where no screen is the primary one.

use tauri::{AppHandle, LogicalSize, Manager, Monitor, Runtime, WebviewWindow};

use crate::window_security::MAIN_LABEL;

/// What the bars of a desktop and the title of a window take, where the system doesn't tell.
const BARS: (f64, f64) = (80.0, 100.0);

/// A screen in pixels, and how many of them are one unit of a window's size.
#[derive(Clone, Copy, Debug)]
pub(super) struct Screen {
    pub(super) corner: (f64, f64),
    pub(super) size: (f64, f64),
    pub(super) scale: f64,
}

impl Screen {
    fn of(monitor: &Monitor) -> Self {
        let (corner, size) = (monitor.position(), monitor.size());
        Self {
            corner: (f64::from(corner.x), f64::from(corner.y)),
            size: (f64::from(size.width), f64::from(size.height)),
            scale: monitor.scale_factor(),
        }
    }

    fn has(&self, place: (f64, f64)) -> bool {
        let within = |at: f64, from: f64, length: f64| {
            let at = (at * self.scale).round();
            from <= at && at < from + length
        };
        within(place.0, self.corner.0, self.size.0) && within(place.1, self.corner.1, self.size.1)
    }
}

/// `size`, held to what the smallest of `screens` has room for.
pub(super) fn held_to(size: (f64, f64), screens: &[Screen]) -> (f64, f64) {
    screens.iter().fold(size, |held, screen| {
        (
            held.0.min(screen.size.0 / screen.scale - BARS.0),
            held.1.min(screen.size.1 / screen.scale - BARS.1),
        )
    })
}

/// A corner of `wanted` that names no other screen. A place is read by the scale of each screen in
/// turn, so with different scales one place can lie in two of them.
pub(super) fn place_on(wanted: Screen, screens: &[Screen]) -> Option<(f64, f64)> {
    let ((x, y), (width, height)) = (wanted.corner, wanted.size);
    [(x, y), (x + width - 1.0, y + height - 1.0)]
        .map(|(x, y)| (x / wanted.scale, y / wanted.scale))
        .into_iter()
        .find(|place| screens.iter().filter(|screen| screen.has(*place)).count() == 1)
}

/// A place on the screen with the main window. A window that gets it before it is built opens in the
/// middle of that screen.
pub(super) fn beside_main<R: Runtime>(app: &AppHandle<R>) -> Option<(f64, f64)> {
    let main = app.get_webview_window(MAIN_LABEL)?;
    let wanted = main.current_monitor().ok().flatten()?;
    place_on(Screen::of(&wanted), &all(&main))
}

/// Under Wayland no screen is the primary one, and the system alone chooses where a window opens. So
/// it gets no larger than every screen has room for.
pub(super) fn hold<R: Runtime>(window: &WebviewWindow<R>, size: (f64, f64)) {
    if !matches!(window.primary_monitor(), Ok(None)) {
        return;
    }
    let (width, height) = held_to(size, &all(window));
    if (width, height) != size {
        let _ = window.set_size(LogicalSize::new(width, height));
    }
}

fn all<R: Runtime>(window: &WebviewWindow<R>) -> Vec<Screen> {
    let monitors = window.available_monitors().unwrap_or_default();
    monitors.iter().map(Screen::of).collect()
}
