use std::sync::Arc;

use tauri::{AppHandle, Runtime};

use super::{Host, open};
use crate::shell::{self, ForgetDoor};

/// The way from the main window's `shell_forget` to this window, for the app to manage.
pub fn door<R: Runtime>(app: &AppHandle<R>, host: Arc<dyn Host>) -> ForgetDoor {
    let app = app.clone();
    ForgetDoor::new(move || open(&host, |panel| shell::open_panel(&app, panel)))
}
