//! The watch over the files of the running app.

use std::sync::Arc;

use tauri::{AppHandle, Manager, Runtime, process::current_binary};

use super::{Files, Pace, Upgrade};
use crate::hub_child::RUNTIME_FOLDER;
use crate::tray::native::{log, resident};

const UPGRADE_WATCH_UNAVAILABLE: &str = "UPGRADE_WATCH_UNAVAILABLE";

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

/// From now on the app ends as if its owner quit it, and starts again, once its files were replaced.
pub(crate) fn watch<R: Runtime>(app: &AppHandle<R>) {
    let Some((upgrade, resident)) = noted(app).zip(resident(app)) else {
        return;
    };
    let quit = resident.quit.clone();
    if upgrade.watch(move || quit.restart()).is_err() {
        log(UPGRADE_WATCH_UNAVAILABLE);
    }
}

#[cfg(all(test, feature = "desktop-tests"))]
#[path = "desktop/tests.rs"]
mod tests;
