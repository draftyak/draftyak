//! The main window's way to the approval window: it names an operation and learns only whether the
//! form opened.

use std::{
    future::Future,
    pin::Pin,
    sync::atomic::{AtomicBool, Ordering},
};

use tauri::{Manager, Runtime, WebviewWindow};

use crate::{
    approval::operation::{Asked, Refusal},
    shell::require_main,
};

type Opening = Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>;

/// Opens the approval window for one operation at a time. The app manages a door as soon as it can
/// reach a hub; until then every request is refused.
pub struct Door {
    open: Box<dyn Fn(Asked) -> Opening + Send + Sync>,
    busy: AtomicBool,
}

impl Door {
    pub fn new<F>(open: impl Fn(Asked) -> F + Send + Sync + 'static) -> Self
    where
        F: Future<Output = Result<(), &'static str>> + Send + 'static,
    {
        Self {
            open: Box::new(move |asked| Box::pin(open(asked))),
            busy: AtomicBool::new(false),
        }
    }

    async fn pass(&self, asked: Asked) -> Result<(), &'static str> {
        if self.busy.swap(true, Ordering::AcqRel) {
            return Err("OPERATION_BUSY");
        }
        let _turn = Turn(&self.busy);
        (self.open)(asked).await
    }
}

struct Turn<'a>(&'a AtomicBool);

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[tauri::command]
pub async fn admin_open<R: Runtime>(
    window: WebviewWindow<R>,
    kind: String,
    ids: Vec<String>,
    preset: Option<String>,
) -> Result<&'static str, &'static str> {
    require_main(&window)?;
    let asked = Asked::new(&kind, &ids, preset.as_deref()).map_err(Refusal::code)?;
    let door = window.try_state::<Door>().ok_or("HUB_NOT_READY")?;
    door.pass(asked).await?;
    Ok("opened")
}
