//! The page's request to go on with the first run. The page names no step and no window: native code
//! finds out what is left to do.

use std::sync::Arc;

use tauri::{Manager, Runtime, WebviewWindow};

use super::{ShellSnapshot, require_main, snapshot};
use crate::onboarding::FirstRun;

pub(super) fn first_run<R: Runtime>(
    window: &WebviewWindow<R>,
) -> Result<Arc<dyn FirstRun>, &'static str> {
    let managed = window.try_state::<Arc<dyn FirstRun>>();
    Ok(managed.ok_or("SHELL_UNAVAILABLE")?.inner().clone())
}

/// Opens the next unfinished step in the approval window. It isn't a synchronous command, because
/// those must not make a window.
#[tauri::command]
pub(super) async fn shell_open_setup<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    first_run(&window)?.open_setup().await?;
    snapshot(window.app_handle())
}
