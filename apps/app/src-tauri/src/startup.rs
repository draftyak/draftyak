use tauri::{App, Builder, Context, Runtime};

use crate::{
    profile::{ProfileChoice, context::validate_app},
    shell,
};

const FAILED: &str = "DESKTOP_STARTUP_FAILED";

/// Builds the app, checks its folders and opens the main window before the app runs. An error in
/// Tauri's setup hook would end in a panic instead of a fixed code.
pub(crate) fn start<R: Runtime>(
    builder: Builder<R>,
    context: Context<R>,
    choice: &ProfileChoice,
) -> Result<App<R>, &'static str> {
    let app = builder.build(context).map_err(|_| FAILED)?;
    validate_app(app.handle(), choice).map_err(|_| FAILED)?;
    shell::open_main(app.handle()).map_err(|_| FAILED)?;
    Ok(app)
}

#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
