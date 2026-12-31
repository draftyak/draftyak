use std::error::Error;

use tauri::{App, AppHandle, Builder, Context, Env, Manager, RESTART_EXIT_CODE, RunEvent, Runtime};

use crate::{
    instance,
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
    quiet: bool,
    hold: impl FnOnce(&App<R>) -> Result<bool, &'static str>,
) -> Result<Option<App<R>>, &'static str> {
    let app = builder.build(context).map_err(|_| FAILED)?;
    validate_app(app.handle(), choice).map_err(|_| FAILED)?;
    if !hold(&app)? {
        return Ok(None);
    }
    if !quiet {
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

/// Managed by an app that starts again on its own while its window is closed or minimized: it comes
/// back without one.
pub(crate) struct InTheTray;

/// Starts the app again after an end that Tauri's `request_restart` asked for. Tauri itself would do
/// that a moment later, but with the arguments of this start: an app that began in the tray would
/// come back without a window, although its owner has just pressed a button.
#[derive(Default)]
pub(crate) struct Restart {
    asked: bool,
}

impl Restart {
    /// Comes after everything else that ends with the app, because the next one needs the profile.
    pub(crate) fn on_event<R: Runtime>(
        &mut self,
        app: &AppHandle<R>,
        event: &RunEvent,
        start: impl FnOnce(&Env),
    ) {
        match event {
            RunEvent::ExitRequested {
                code: Some(RESTART_EXIT_CODE),
                ..
            } => self.asked = true,
            RunEvent::Exit if self.asked => {
                let mut env = app.env();
                let quiet = app.try_state::<InTheTray>().is_some();
                env.args_os = instance::again(env.args_os, quiet);
                app.cleanup_before_exit();
                start(&env);
            }
            _ => {}
        }
    }
}

#[cfg(all(test, not(target_os = "macos"), feature = "native-engine-tests"))]
mod native_engine_tests;
#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
