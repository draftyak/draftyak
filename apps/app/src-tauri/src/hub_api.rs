//! The main window's way to its hub: single requests, which the page names, and the hub's events.
//! The address, the route and the device's certificate are added here and never shown to the page.

mod catalogue;

use std::sync::{Arc, OnceLock};

use tauri::{
    Runtime, State, WebviewWindow,
    ipc::{Channel, Response},
};
use tokio::sync::Semaphore;

use crate::{
    events_adapter::{Streams, WebPage},
    shell::require_main,
    transport_adapter::{HubClient, HubError},
};

/// This profile's device keys aren't open, so no hub can be asked yet.
pub const HUB_NOT_OPEN: &str = "HUB_NOT_OPEN";
pub const HUB_TOO_MANY_CALLS: &str = "HUB_TOO_MANY_CALLS";
/// Requests of the page at once. The client lets fewer of them reach the hub at the same time.
const CALLS: usize = 32;

type Client = Box<dyn Fn() -> Option<Arc<HubClient>> + Send + Sync>;

pub struct HubApi {
    client: OnceLock<Client>,
    calls: Semaphore,
    streams: Streams,
}

impl Default for HubApi {
    fn default() -> Self {
        Self {
            client: OnceLock::new(),
            calls: Semaphore::new(CALLS),
            streams: Streams::default(),
        }
    }
}

impl HubApi {
    /// Names the owner of the hub's client. Only the first one counts, and until then every
    /// command refuses.
    pub fn serve(&self, client: impl Fn() -> Option<Arc<HubClient>> + Send + Sync + 'static) {
        let _ = self.client.set(Box::new(client));
    }

    /// The page was loaded again, or its window is gone.
    pub(crate) fn page_ended(&self) {
        self.streams.end();
    }

    fn client(&self) -> Result<Arc<HubClient>, &'static str> {
        let client = self.client.get().and_then(|client| client());
        client.ok_or(HUB_NOT_OPEN)
    }
}

/// Sends one catalogued operation once. A refusal is a fixed code, the hub's own or this app's.
#[tauri::command]
pub(crate) async fn hub_request<R: Runtime>(
    window: WebviewWindow<R>,
    api: State<'_, HubApi>,
    operation: String,
    id: Option<String>,
    before: Option<String>,
    body: Option<String>,
) -> Result<Response, &'static str> {
    require_main(&window)?;
    let request = catalogue::request(
        &operation,
        id.as_deref(),
        before.as_deref(),
        body.as_deref(),
    )?;
    let client = api.client()?;
    let _call = api.calls.try_acquire().map_err(|_| HUB_TOO_MANY_CALLS)?;
    let answer = client.request(&request).await.map_err(HubError::code)?;
    Ok(Response::new(answer.body().to_vec()))
}

/// Passes the hub's events after a cursor on to the page, and answers when the stream has ended:
/// with the number of frames, which the page may still be receiving.
#[tauri::command]
pub(crate) async fn hub_events<R: Runtime>(
    window: WebviewWindow<R>,
    api: State<'_, HubApi>,
    after: Option<String>,
    channel: Channel<String>,
) -> Result<u64, &'static str> {
    require_main(&window)?;
    let client = api.client()?;
    let page = WebPage { window, channel };
    api.streams.run(&client, after.as_deref(), &page).await
}

/// Ends the open stream and answers once it is closed.
#[tauri::command]
pub(crate) async fn hub_events_stop<R: Runtime>(
    window: WebviewWindow<R>,
    api: State<'_, HubApi>,
) -> Result<(), &'static str> {
    require_main(&window)?;
    api.streams.stop().await;
    Ok(())
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
mod engine_tests;
#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
