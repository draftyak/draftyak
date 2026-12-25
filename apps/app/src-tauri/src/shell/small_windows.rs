//! The main window's way to two questions in the approval window: whether a link of a mail may be
//! opened, and whether the hub may be forgotten. The page decides neither.

use tauri::{Manager, Runtime, WebviewWindow, async_runtime};

use super::{ShellSnapshot, require_main, snapshot};
use crate::external::MailLink;

/// This profile's hub isn't known yet.
const FORGET_UNAVAILABLE: &str = "HUB_FORGET_UNAVAILABLE";

/// Opens the forget window and waits for it, or says why not with a fixed code. The app manages it
/// with its hub.
pub struct ForgetDoor(Box<dyn Fn() -> Result<(), &'static str> + Send + Sync>);

impl ForgetDoor {
    pub fn new(open: impl Fn() -> Result<(), &'static str> + Send + Sync + 'static) -> Self {
        Self(Box::new(open))
    }

    fn open(&self) -> Result<(), &'static str> {
        (self.0)()
    }
}

/// The hub can't say yet which address a link of a mail has, so nothing is asked or opened.
#[tauri::command]
pub(super) async fn open_link<R: Runtime>(
    window: WebviewWindow<R>,
    message: String,
    link: u32,
    host: String,
) -> Result<(), &'static str> {
    require_main(&window)?;
    MailLink::new(message, link, host)?;
    Err(MailLink::UNKNOWN)
}

#[tauri::command]
pub(super) async fn shell_forget<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    let app = window.app_handle().clone();
    async_runtime::spawn_blocking(move || {
        let door = app.try_state::<ForgetDoor>().ok_or(FORGET_UNAVAILABLE)?;
        door.open()
    })
    .await
    .map_err(|_| FORGET_UNAVAILABLE)??;
    snapshot(window.app_handle())
}
