//! The main window's way to the approval window: it names an operation and learns only whether the
//! form opened.

use std::{
    future::Future,
    pin::Pin,
    sync::atomic::{AtomicBool, Ordering},
};

use draftyak_protocol::statements::common;
use tauri::{Manager, Runtime, WebviewWindow};

use crate::{
    approval::operation::{Asked, Kind, Refusal},
    shell::require_main,
};

type Opening = Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>;
type Way<T> = Box<dyn Fn(T) -> Opening + Send + Sync>;

/// Opens the approval window for one request at a time. The app manages a door as soon as it can
/// reach a hub; until then every request is refused.
pub struct Door {
    open: Way<Asked>,
    slack_tokens: Option<Way<String>>,
    busy: AtomicBool,
}

impl Door {
    pub fn new<F>(open: impl Fn(Asked) -> F + Send + Sync + 'static) -> Self
    where
        F: Future<Output = Result<(), &'static str>> + Send + 'static,
    {
        Self {
            open: Box::new(move |asked| Box::pin(open(asked))),
            slack_tokens: None,
            busy: AtomicBool::new(false),
        }
    }

    /// Also opens the form for the two tokens of a Slack connection, by that connection's ID.
    pub fn with_slack_tokens<F>(
        mut self,
        open: impl Fn(String) -> F + Send + Sync + 'static,
    ) -> Self
    where
        F: Future<Output = Result<(), &'static str>> + Send + 'static,
    {
        self.slack_tokens = Some(Box::new(move |flow| Box::pin(open(flow))));
        self
    }

    fn turn(&self) -> Result<Turn<'_>, &'static str> {
        if self.busy.swap(true, Ordering::AcqRel) {
            return Err("OPERATION_BUSY");
        }
        Ok(Turn(&self.busy))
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
    // The hub would make a backup that nobody fetches. The page has a command of its own for one.
    if asked.kind() == Kind::DataBackup {
        return Err(Refusal::Kind.code());
    }
    let door = window.try_state::<Door>().ok_or("HUB_NOT_READY")?;
    let _turn = door.turn()?;
    (door.open)(asked).await?;
    Ok("opened")
}

/// The page names the connection that needs the tokens. It never gets one of them, nor what came of
/// them.
#[tauri::command]
pub async fn slack_tokens_open<R: Runtime>(
    window: WebviewWindow<R>,
    flow: String,
) -> Result<&'static str, &'static str> {
    require_main(&window)?;
    if !common::id(&flow) {
        return Err("SLACK_FLOW_INVALID");
    }
    let door = window.try_state::<Door>().ok_or("HUB_NOT_READY")?;
    let open = door.slack_tokens.as_ref().ok_or("HUB_NOT_READY")?;
    let _turn = door.turn()?;
    open(flow).await?;
    Ok("opened")
}
