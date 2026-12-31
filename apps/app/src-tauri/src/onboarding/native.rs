//! The first run of the profile that this app holds.

use std::{sync::Arc, time::Duration};

use draftyak_transport::key_store::{NativeProfileScope, NativeRecoveryCodeStore};
use tauri::{AppHandle, Manager, Runtime, async_runtime};
use tokio::{sync::watch, time::sleep};

use super::{
    FirstRun,
    choice::Choice,
    recovery::RecoveryKeeper,
    steps::{Host, Open, Steps},
};
use crate::{
    approval::desk::PANEL_BUSY,
    native_profile::desktop::data_directory,
    tray::native::{log, resident},
};

const BUSY_PAUSE: Duration = Duration::from_secs(1);

/// Made before the hub's owner, because the start material asks it for the code.
pub fn keeper<R: Runtime>(app: &AppHandle<R>, scope: NativeProfileScope) -> Arc<RecoveryKeeper> {
    let app = app.clone();
    Arc::new(RecoveryKeeper::new(
        move || NativeRecoveryCodeStore::open_profile(&scope),
        move || data_directory(&app),
    ))
}

/// Runs once, when the event loop is ready and the tray stands: gives the page its commands, starts
/// what was chosen earlier and opens the setup when it is due. `changes` wakes after each change of
/// the host.
pub fn start<R: Runtime, S: Send + Sync + 'static>(
    app: &AppHandle<R>,
    host: Arc<dyn Host>,
    mut changes: watch::Receiver<S>,
    keeper: Arc<RecoveryKeeper>,
    open: Open,
) -> Result<(), &'static str> {
    let folder = data_directory(app).ok_or("DESKTOP_PROFILE_UNAVAILABLE")?;
    let own = app.clone();
    let steps = Arc::new(Steps::new(
        Choice::in_folder(&folder),
        host,
        keeper,
        move || resident(&own).map(|resident| resident.autostart.clone()),
        open,
    ));
    let commands: Arc<dyn FirstRun> = steps.clone();
    app.manage(commands);
    async_runtime::spawn(async move {
        if let Err(code) = steps.resume().await {
            log(code);
        }
        loop {
            match steps.changed().await {
                // A running press or a form that asks for a key keeps the window until it ends.
                Err(PANEL_BUSY) => {
                    sleep(BUSY_PAUSE).await;
                    continue;
                }
                Err(code) => log(code),
                Ok(()) => {}
            }
            if changes.changed().await.is_err() {
                return;
            }
        }
    });
    Ok(())
}
