//! The main window's way to the form that takes a device's access away. It names the device and
//! learns only whether the form opened.

use std::{future::Future, pin::Pin};

use draftyak_protocol::statements::common;
use tauri::{Manager, Runtime, WebviewWindow};
use tokio::sync::Mutex;

use crate::shell::require_main;

type Opening = Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>;

/// Opens the approval window for one device at a time. The app manages a door as soon as it can
/// reach a hub; until then every request is refused.
pub struct RemovalDoor {
    open: Box<dyn Fn(String) -> Opening + Send + Sync>,
    turn: Mutex<()>,
}

impl RemovalDoor {
    pub fn new<F>(open: impl Fn(String) -> F + Send + Sync + 'static) -> Self
    where
        F: Future<Output = Result<(), &'static str>> + Send + 'static,
    {
        Self {
            open: Box::new(move |id| Box::pin(open(id))),
            turn: Mutex::default(),
        }
    }

    async fn pass(&self, id: String) -> Result<(), &'static str> {
        let _turn = self.turn.try_lock().map_err(|_| "OPERATION_BUSY")?;
        (self.open)(id).await
    }
}

#[tauri::command]
pub async fn device_removal_open<R: Runtime>(
    window: WebviewWindow<R>,
    id: String,
) -> Result<&'static str, &'static str> {
    require_main(&window)?;
    if !common::id(&id) {
        return Err("DEVICE_ID_INVALID");
    }
    let door = window.try_state::<RemovalDoor>().ok_or("HUB_NOT_READY")?;
    door.pass(id).await?;
    Ok("opened")
}
