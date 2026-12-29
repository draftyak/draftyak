//! "Back up now" for the main window's page. It asks for a backup, hears how far it is and calls it
//! off. What its owner approves, where the file goes and the file itself never come here.

use std::sync::Arc;

use tauri::{Manager, Runtime, State, WebviewWindow, async_runtime, ipc::Channel};
use tokio::sync::watch;

use super::{Watch, require_main};
use crate::{backup::Snapshot, onboarding::Work};

/// The app's backups, which it manages as soon as it can reach a hub.
pub trait Backups: Send + Sync {
    fn snapshot(&self) -> Snapshot;
    /// Changes with every snapshot.
    fn changes(&self) -> watch::Receiver<()>;
    /// Opens the approval window. Nothing is backed up before its owner has confirmed it there.
    fn start(self: Arc<Self>) -> Work;
    /// Asks again where a backup goes that waits for its place.
    fn choose_again(&self) -> Result<(), &'static str>;
    fn stop(&self);
}

/// The page that hears of a backup's progress.
#[derive(Default)]
pub(super) struct BackupWatch(pub(super) Watch);

fn backups<R: Runtime>(window: &WebviewWindow<R>) -> Result<Arc<dyn Backups>, &'static str> {
    require_main(window)?;
    let backups = window
        .try_state::<Arc<dyn Backups>>()
        .ok_or("HUB_NOT_READY")?;
    Ok(backups.inner().clone())
}

#[tauri::command]
pub(super) async fn backup_start<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<Snapshot, &'static str> {
    let backups = backups(&window)?;
    backups.clone().start().await?;
    Ok(backups.snapshot())
}

#[tauri::command]
pub(super) fn backup_choose<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<Snapshot, &'static str> {
    let backups = backups(&window)?;
    backups.choose_again()?;
    Ok(backups.snapshot())
}

#[tauri::command]
pub(super) fn backup_stop<R: Runtime>(window: WebviewWindow<R>) -> Result<Snapshot, &'static str> {
    let backups = backups(&window)?;
    backups.stop();
    Ok(backups.snapshot())
}

#[tauri::command]
pub(super) fn backup_state<R: Runtime>(window: WebviewWindow<R>) -> Result<Snapshot, &'static str> {
    Ok(backups(&window)?.snapshot())
}

/// Sends an empty message after each change that follows this answer.
#[tauri::command]
pub(super) fn backup_watch<R: Runtime>(
    window: WebviewWindow<R>,
    watch: State<'_, BackupWatch>,
    channel: Channel<()>,
) -> Result<Snapshot, &'static str> {
    let backups = backups(&window)?;
    let mut changes = backups.changes();
    watch.0.replace(Some(async_runtime::spawn(async move {
        while changes.changed().await.is_ok() && channel.send(()).is_ok() {}
    })));
    Ok(backups.snapshot())
}
