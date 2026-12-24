//! What the tray, Quit and a wake need from the hub this app runs. The hub's supervisor and its
//! device connection provide it. Until they do, [`NoHub`] refuses.

use std::time::Duration;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubState {
    /// This app runs no hub: none is set up, or it runs as a service or on another computer, so
    /// closing the app stops nothing.
    Elsewhere,
    Starting,
    /// It opens its store, which can take minutes when that is large.
    Opening,
    Running,
    /// It ended, and nothing starts it again.
    Stopped,
}

/// Every call but `state` may wait, for a few seconds at most, and none may need the event loop: it
/// waits for `stop` itself when the session ends. An error is a fixed code.
pub trait HubLink: Send + Sync {
    /// Returns at once, since the event loop asks too.
    fn state(&self) -> HubState;

    /// The answer of `GET /device/v1/scheduling/outbox`, as received.
    fn scheduled_summary(&self) -> Result<Vec<u8>, &'static str>;

    /// `POST /device/v1/sync/pause`. The hub keeps the state, and it never holds back the reads
    /// just before a send.
    fn pause_sync(&self, paused: bool) -> Result<(), &'static str>;

    /// The `{"power":"resumed"}` frame: the hub's scheduler looks at its clock at once.
    fn resumed(&self) -> Result<(), &'static str>;

    /// Stops new sends first, lets running work finish for at most `drain`, and returns once the hub
    /// and every process it started are gone. An error means that could not be confirmed.
    fn stop(&self, drain: Duration) -> Result<(), &'static str>;
}

/// What the supervisor tells the app. Every call returns at once and may come from any thread.
pub trait HubEvents: Send + Sync {
    /// A `{"keepAwake": untilMs | null}` frame from the hub's start number `run`. Each start has a
    /// higher number than the one before.
    fn keep_awake(&self, run: u64, until_ms: Option<u64>);

    /// The process of that start ended, for whatever reason.
    fn exited(&self, run: u64);

    /// [`HubLink::state`] changed, or something the tray shows did.
    fn changed(&self);
}

pub const HUB_UNAVAILABLE: &str = "HUB_UNAVAILABLE";

/// An app that runs no hub.
pub struct NoHub;

impl HubLink for NoHub {
    fn state(&self) -> HubState {
        HubState::Elsewhere
    }

    fn scheduled_summary(&self) -> Result<Vec<u8>, &'static str> {
        Err(HUB_UNAVAILABLE)
    }

    fn pause_sync(&self, _paused: bool) -> Result<(), &'static str> {
        Err(HUB_UNAVAILABLE)
    }

    fn resumed(&self) -> Result<(), &'static str> {
        Err(HUB_UNAVAILABLE)
    }

    fn stop(&self, _drain: Duration) -> Result<(), &'static str> {
        Ok(())
    }
}
