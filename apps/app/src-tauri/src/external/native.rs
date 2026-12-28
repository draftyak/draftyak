use std::sync::{Arc, atomic::AtomicBool};

use draftyak_sidecar_platform::browser;
use tauri::{AppHandle, Runtime, async_runtime};

use super::{
    Destination,
    question::{OpenError, Outcome, ask},
};
use crate::shell;

static ASKING: AtomicBool = AtomicBool::new(false);

fn open(address: &str) -> Result<(), OpenError> {
    browser::open(address).map_err(|error| match error {
        browser::OpenError::NoBrowser => OpenError::NoBrowser,
        browser::OpenError::Cancelled => OpenError::Cancelled,
        browser::OpenError::TooLong => OpenError::TooLong,
        browser::OpenError::Failed => OpenError::Failed,
    })
}

/// Asks the owner in the approval window and opens the address after a yes. The question goes away
/// when this future is dropped.
pub async fn ask_and_open<R: Runtime>(app: &AppHandle<R>, destination: Destination) -> Outcome {
    let app = app.clone();
    ask(&ASKING, destination, Arc::new(open), |panel| async move {
        let shown = async_runtime::spawn_blocking(move || shell::open_panel(&app, panel)).await;
        shown.unwrap_or(Err("APPROVAL_WINDOW_UNAVAILABLE"))
    })
    .await
}
