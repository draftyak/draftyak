//! The hub's events for the main window's page. One stream is open at a time. It belongs to one
//! load of the page and ends with it, when the page stops it or asks for another, and with the
//! trust in its hub. It never reopens by itself: the page goes on from its last cursor.

use std::{future::poll_fn, pin::pin, task::Poll, time::Duration};

use draftyak_protocol::jcs;
use draftyak_transport::device_events::{DeviceEvent, EventsError, ResetReason};
use serde_json::json;
use tauri::{Runtime, WebviewWindow, ipc::Channel};
use tokio::{
    sync::{Mutex, watch},
    time::timeout,
};

use crate::transport_adapter::{HubClient, HubError};

/// The page didn't keep up, so its stream was closed.
pub const HUB_EVENTS_TOO_SLOW: &str = "HUB_EVENTS_TOO_SLOW";
/// Frames that may be on their way to the page at once.
const UNREAD: u64 = 64;
/// How long the page may take to run them.
const PATIENCE: Duration = Duration::from_secs(10);
/// A page that is still loading can drop the question whether it has run them.
const ASK_AGAIN: Duration = Duration::from_secs(1);
/// Tauri 2.12.4 runs a message below this size in the page itself. The page has to fetch a larger
/// one with a command of Tauri's own, which the isolation hook refuses.
const DIRECT_BYTES: usize = 8192;

/// The page behind a stream.
pub(crate) trait Page: Sync {
    /// Hands one frame on. The page runs the frames in order.
    fn frame(&self, text: String) -> Result<(), &'static str>;
    /// Raises `read` to `sent` after the page has run all that was handed on before.
    fn ask(&self, sent: u64, read: watch::Sender<u64>);
}

pub(crate) struct WebPage<R: Runtime> {
    pub(crate) window: WebviewWindow<R>,
    pub(crate) channel: Channel<String>,
}

impl<R: Runtime> Page for WebPage<R> {
    fn frame(&self, text: String) -> Result<(), &'static str> {
        self.channel.send(text).map_err(|_| "SHELL_UNAVAILABLE")
    }

    fn ask(&self, sent: u64, read: watch::Sender<u64>) {
        let _ = self.window.eval_with_callback("0", move |_| {
            read.send_modify(|read| *read = sent.max(*read));
        });
    }
}

#[derive(Default)]
pub(crate) struct Streams {
    /// Numbers the streams. A higher number ends the stream before it.
    latest: watch::Sender<u64>,
    /// Held by the open stream.
    open: Mutex<()>,
}

impl Streams {
    fn next(&self) -> u64 {
        let mut next = 0;
        self.latest.send_modify(|latest| {
            *latest += 1;
            next = *latest;
        });
        next
    }

    /// Ends the open stream without waiting for it.
    pub(crate) fn end(&self) {
        self.next();
    }

    /// Ends the open stream and returns once it is closed. It doesn't wait for a stream that was
    /// asked for later, which it hasn't ended.
    pub(crate) async fn stop(&self) {
        drop(self.instead(self.open.lock()).await);
    }

    /// Opens a stream in place of the last one, and returns how many frames the page was handed
    /// once this one has ended.
    pub(crate) async fn run(
        &self,
        client: &HubClient,
        after: Option<&str>,
        page: &impl Page,
    ) -> Result<u64, &'static str> {
        let mut sent = 0;
        let stream = async {
            let _open = self.open.lock().await;
            relay(client, after, page, &mut sent).await
        };
        self.instead(stream).await.unwrap_or(Ok(()))?;
        Ok(sent)
    }

    /// Ends the open stream and runs `work`, which ends in turn when anything else comes.
    async fn instead<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        let own = self.next();
        let mut latest = self.latest.subscribe();
        unless(latest.wait_for(|latest| *latest != own), work).await
    }
}

/// Runs `work` and drops it when `ended` comes first.
async fn unless<T>(ended: impl Future, work: impl Future<Output = T>) -> Option<T> {
    let (mut ended, mut work) = (pin!(ended), pin!(work));
    poll_fn(|context| {
        if ended.as_mut().poll(context).is_ready() {
            return Poll::Ready(None);
        }
        work.as_mut().poll(context).map(Some)
    })
    .await
}

async fn relay(
    client: &HubClient,
    after: Option<&str>,
    page: &impl Page,
    sent: &mut u64,
) -> Result<(), &'static str> {
    let mut events = client.events(after).await.map_err(HubError::code)?;
    let read = watch::Sender::new(0);
    while let Some(event) = events.next().await.map_err(HubError::code)? {
        page.frame(text(&event)?)?;
        *sent += 1;
        if sent.is_multiple_of(UNREAD) {
            let waited = events.during(caught_up(page, *sent, &read)).await;
            waited.map_err(HubError::code)??;
        }
    }
    Ok(())
}

/// Returns once the page has run the first `sent` frames.
async fn caught_up(
    page: &impl Page,
    sent: u64,
    read: &watch::Sender<u64>,
) -> Result<(), &'static str> {
    let mut seen = read.subscribe();
    let asking = async {
        loop {
            page.ask(sent, read.clone());
            let answer = seen.wait_for(|seen| *seen >= sent);
            if timeout(ASK_AGAIN, answer).await.is_ok() {
                return;
            }
        }
    };
    timeout(PATIENCE, asking)
        .await
        .map_err(|_| HUB_EVENTS_TOO_SLOW)
}

/// A checked frame in the contract's own form.
fn text(event: &DeviceEvent) -> Result<String, &'static str> {
    let frame = match event {
        DeviceEvent::Ready { cursor } => json!({ "type": "ready", "cursor": cursor }),
        DeviceEvent::Event { cursor, kind, ids } => {
            json!({ "type": "event", "cursor": cursor, "kind": kind, "ids": ids })
        }
        DeviceEvent::Reset { reason } => json!({
            "type": "reset",
            "reason": match reason {
                ResetReason::CursorExpired => "cursor_expired",
                ResetReason::EpochChanged => "epoch_changed",
                ResetReason::ResyncRequired => "resync_required",
            },
        }),
    };
    jcs::canonicalize(&frame)
        .ok()
        .filter(|text| message_bytes(text).is_some_and(|bytes| bytes < DIRECT_BYTES))
        .ok_or(EventsError::InvalidFrame.code())
}

/// The size of a frame as the message that Tauri makes of it.
fn message_bytes(text: &str) -> Option<usize> {
    serde_json::to_string(text)
        .ok()
        .map(|message| message.len())
}

#[cfg(test)]
mod tests;
