//! The main window's way to the pairing. It opens the approval window, and the page learns the
//! shell's state and nothing about the pairing itself.

use tauri::{Manager, Runtime, WebviewWindow, async_runtime};

use super::{ShellSnapshot, require_main, snapshot};

/// This profile can't be paired yet.
const PAIR_UNAVAILABLE: &str = "PAIR_UNAVAILABLE";

/// All that the shell knows of the pairing. The app manages it once the pairing is ready.
pub struct PairingDoor {
    open: Box<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    waits: Box<dyn Fn() -> bool + Send + Sync>,
}

impl PairingDoor {
    /// `open` opens the pairing in the approval window and waits for it, or says why not with a fixed
    /// code.
    pub fn new(
        open: impl Fn() -> Result<(), &'static str> + Send + Sync + 'static,
        waits: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            open: Box::new(open),
            waits: Box::new(waits),
        }
    }

    /// Whether the hub still has to confirm this computer.
    pub fn is_waiting(&self) -> bool {
        (self.waits)()
    }
}

#[tauri::command]
pub(super) async fn shell_open_pairing<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    let app = window.app_handle().clone();
    async_runtime::spawn_blocking(move || {
        let door = app.try_state::<PairingDoor>().ok_or(PAIR_UNAVAILABLE)?;
        (door.open)()
    })
    .await
    .map_err(|_| PAIR_UNAVAILABLE)??;
    snapshot(window.app_handle())
}
