//! The watch over the files of the running app.

use std::sync::{Arc, mpsc};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, process::current_binary};

use super::{Files, Pace, Upgrade};
use crate::backup::native::Backup;
use crate::hub_child::RUNTIME_FOLDER;
use crate::restore::Restores;
use crate::tray::native::{log, resident};
use crate::window_security::{MAIN_LABEL, TRUSTED_LABEL};

const UPGRADE_WATCH_UNAVAILABLE: &str = "UPGRADE_WATCH_UNAVAILABLE";

/// What a browser asks a page before it closes it. The page says no while it has unsaved text.
const MAY_CLOSE: &str = r#"window.dispatchEvent(new Event("beforeunload", { cancelable: true }))"#;
const ANSWER_WAIT: Duration = Duration::from_secs(5);

/// Notes what the app runs from, before anything that may take long. The program is the one that a
/// restart starts.
pub(crate) fn note<R: Runtime>(app: &AppHandle<R>) {
    let resources = app.path().resource_dir().unwrap_or_default();
    let files = Files {
        program: current_binary(&app.env()).unwrap_or_default(),
        runtime: resources.join(RUNTIME_FOLDER),
    };
    app.manage(Arc::new(Upgrade::new(files, Pace::default())));
}

pub(crate) fn noted<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<Upgrade>> {
    app.try_state::<Arc<Upgrade>>()
        .map(|upgrade| upgrade.inner().clone())
}

/// From now on the app ends as if its owner quit it, and starts again, once its files were replaced
/// and its owner would lose nothing.
pub(crate) fn watch<R: Runtime>(app: &AppHandle<R>) {
    let Some((upgrade, resident)) = noted(app).zip(resident(app)) else {
        return;
    };
    let (quit, app) = (resident.quit.clone(), app.clone());
    let restart = move || {
        if !holds_work(&app) {
            quit.restart();
        }
    };
    if upgrade.watch(restart).is_err() {
        log(UPGRADE_WATCH_UNAVAILABLE);
    }
}

/// Whether the owner is asked something in the approval window, a backup is on its way, a hub comes
/// back from one, or the main window has unsaved text. A page that gives no answer may hold such
/// text too.
fn holds_work<R: Runtime>(app: &AppHandle<R>) -> bool {
    let backup = app.try_state::<Arc<Backup>>();
    let restores = app.try_state::<Arc<Restores>>();
    if app.get_webview_window(TRUSTED_LABEL).is_some()
        || backup.is_some_and(|backup| backup.is_running())
        || restores.is_some_and(|restores| restores.is_running())
    {
        return true;
    }
    let Some(main) = app.get_webview_window(MAIN_LABEL) else {
        return false;
    };
    let (sender, answer) = mpsc::channel();
    let asked = main.eval_with_callback(MAY_CLOSE, move |answer| {
        let _ = sender.send(answer);
    });
    asked.is_err() || answer.recv_timeout(ANSWER_WAIT).as_deref() != Ok("true")
}

#[cfg(all(test, feature = "desktop-tests"))]
#[path = "desktop/tests.rs"]
mod tests;
