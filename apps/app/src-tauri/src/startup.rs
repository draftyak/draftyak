use std::error::Error;

use tauri::{App, AppHandle, Builder, Context, RunEvent, Runtime};

use crate::{
    autostart::launch::How,
    profile::{ProfileChoice, context::validate_app},
    shell,
};

const FAILED: &str = "DESKTOP_STARTUP_FAILED";

/// Builds the app, checks its folders, lets `hold` take the profile and opens the main window, unless
/// this start is a quiet one, before the app runs. There is no app to run when `hold` says that
/// another one has the profile. An error in Tauri's setup hook would end in a panic instead of a
/// fixed code.
pub(crate) fn start<R: Runtime>(
    builder: Builder<R>,
    context: Context<R>,
    choice: &ProfileChoice,
    how: How,
    hold: impl FnOnce(&App<R>) -> Result<bool, &'static str>,
) -> Result<Option<App<R>>, &'static str> {
    let app = builder.build(context).map_err(|_| FAILED)?;
    validate_app(app.handle(), choice).map_err(|_| FAILED)?;
    if !hold(&app)? {
        return Ok(None);
    }
    if how != How::Minimized {
        // With the profile held, a further start can already have asked for this window.
        shell::open_main_once(app.handle()).map_err(|_| FAILED)?;
    }
    Ok(Some(app))
}

/// Starts what needs a running event loop, as the tray does on macOS. If that fails, the app ends
/// with the same code.
pub(crate) fn when_ready<R: Runtime, T>(
    app: &AppHandle<R>,
    event: &RunEvent,
    begin: impl FnOnce() -> Result<T, Box<dyn Error>>,
) {
    if matches!(event, RunEvent::Ready) && begin().is_err() {
        eprintln!("{FAILED}");
        app.exit(1);
    }
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
mod native_engine_tests;
#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
