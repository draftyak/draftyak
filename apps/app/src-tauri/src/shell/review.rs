//! Opening a review from the main window. Its page names one item and learns only whether the review
//! is open.

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use draftyak_protocol::statements::common;
use serde::Deserialize;
use tauri::{Manager, Runtime, WebviewWindow, async_runtime};

use super::{
    panels::{APPROVAL_WINDOW_UNAVAILABLE, desk, offer, present},
    require_main,
};
use crate::approval::{
    desk::Desk,
    panel::Panel,
    send::{SendPanel, fetch, hub::SendSource},
    time::Clock,
};

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Send,
}

/// Counts what the page asked for. Only the last of it is shown.
#[derive(Default)]
pub(super) struct Asked(AtomicU64);

#[tauri::command]
pub(super) async fn review_open<R: Runtime>(
    window: WebviewWindow<R>,
    kind: Kind,
    id: String,
) -> Result<&'static str, &'static str> {
    require_main(&window)?;
    let Kind::Send = kind;
    if !common::id(&id) {
        return Err("REVIEW_ID_INVALID");
    }
    let app = window.app_handle().clone();
    let hub = app
        .try_state::<SendSource>()
        .and_then(|source| source.hub())
        .ok_or("HUB_NOT_READY")?;
    let asked = app.state::<Asked>().0.fetch_add(1, Ordering::Relaxed) + 1;
    let read = fetch(&*hub, &id).await;
    let panel = SendPanel::new(hub, id, read, Arc::new(Clock::system));
    let refusal = panel.refusal();
    let told = desk(&app);
    let following = panel.follow(move || told.hub_changed());
    async_runtime::spawn_blocking(move || {
        let last = |desk: &Desk, mut panel: Box<dyn Panel>| {
            if app.state::<Asked>().0.load(Ordering::Relaxed) == asked {
                return offer(desk, panel);
            }
            panel.closed();
            Err("REVIEW_REPLACED")
        };
        present(&app, Box::new(panel), last)
    })
    .await
    .map_err(|_| APPROVAL_WINDOW_UNAVAILABLE)??;
    // Its first reading comes after this, so the panel is there to hear of it.
    async_runtime::spawn(following);
    refusal.map_or(Ok("opened"), |refusal| Err(refusal.code()))
}
