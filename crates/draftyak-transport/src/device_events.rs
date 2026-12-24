//! The hub's event stream on one pinned connection. Its single owner reads the frames in order
//! and always learns how the stream ended; reconnecting is the owner's decision.

use std::{fmt, time::Duration};

use draftyak_protocol::{
    device_api::{self, DEVICE_API_ROUTES},
    jcs,
};
use serde::Deserialize;

use crate::{
    tls::PinnedConnection,
    websocket::{Reception, Timeouts, WebSocketConnection, WebSocketError, WebSocketMessage},
};

const ROUTE: &str = "events";
const SUBPROTOCOL: &str = "draftyak.events.v1";
/// The hub sends nothing between events, so silence is probed before it counts as a failure.
const QUIET: Duration = Duration::from_secs(20);
const REPLY: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResetReason {
    CursorExpired,
    EpochChanged,
    ResyncRequired,
}
#[derive(Clone, Eq, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum DeviceEvent {
    Ready {
        cursor: String,
    },
    Event {
        cursor: String,
        kind: String,
        ids: Vec<String>,
    },
    /// The stream's last frame: everything must be read again.
    Reset {
        reason: ResetReason,
    },
}
impl fmt::Debug for DeviceEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Ready { .. } => "Ready([redacted])",
            Self::Event { .. } => "Event([redacted])",
            Self::Reset { .. } => "Reset([redacted])",
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EventsError {
    InvalidRequest,
    /// The hub answered, but did not open the stream.
    Refused,
    Disconnected,
    TimedOut,
    /// A frame outside the contract ended the stream.
    InvalidFrame,
}
impl EventsError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "HUB_REQUEST_INVALID",
            Self::Refused => "HUB_EVENTS_REFUSED",
            Self::Disconnected => "HUB_DISCONNECTED",
            Self::TimedOut => "HUB_TIMED_OUT",
            Self::InvalidFrame => "HUB_ANSWER_INVALID",
        }
    }
    fn opening(error: WebSocketError) -> Self {
        match error {
            WebSocketError::InvalidInput => Self::InvalidRequest,
            WebSocketError::ConnectionFailed | WebSocketError::Closed => Self::Disconnected,
            WebSocketError::TimedOut => Self::TimedOut,
            WebSocketError::InvalidResponse | WebSocketError::TooLarge => Self::Refused,
        }
    }
    fn reading(error: WebSocketError) -> Self {
        match error {
            WebSocketError::InvalidInput => Self::InvalidRequest,
            WebSocketError::ConnectionFailed | WebSocketError::Closed => Self::Disconnected,
            WebSocketError::TimedOut => Self::TimedOut,
            WebSocketError::InvalidResponse | WebSocketError::TooLarge => Self::InvalidFrame,
        }
    }
}
impl fmt::Display for EventsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidRequest => "event cursor is outside the device contract",
            Self::Refused => "hub did not open the event stream",
            Self::Disconnected => "event stream connection ended",
            Self::TimedOut => "event stream deadline exceeded",
            Self::InvalidFrame => "event frame is outside the device contract",
        })
    }
}
impl std::error::Error for EventsError {}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Stage {
    /// The contract's first frame, `ready` or `reset`, has not arrived.
    Opening,
    Streaming,
    /// Silent for [`QUIET`]; the hub owes an answer to a ping.
    Probing,
    Ended,
}

/// An open event stream. Dropping it, or cancelling [`Self::next`], ends its connection.
pub struct DeviceEvents {
    socket: WebSocketConnection,
    stage: Stage,
}
impl fmt::Debug for DeviceEvents {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DeviceEvents([redacted])")
    }
}
impl DeviceEvents {
    /// Asks for everything after `after`, or from now on without a cursor.
    pub async fn open(
        connection: PinnedConnection,
        after: Option<&str>,
    ) -> Result<Self, EventsError> {
        let request = jcs::canonicalize(&serde_json::json!({ "after": after }))
            .map_err(|_| EventsError::InvalidRequest)?;
        let route = DEVICE_API_ROUTES
            .iter()
            .find(|route| route.id == ROUTE)
            .filter(|_| device_api::check_route_request_bytes(ROUTE, Some(request.as_bytes())))
            .ok_or(EventsError::InvalidRequest)?;
        let mut socket = WebSocketConnection::upgrade(
            connection,
            route.path,
            Some(SUBPROTOCOL),
            Timeouts::default(),
        )
        .await
        .map_err(EventsError::opening)?;
        socket
            .send_text(&request)
            .await
            .map_err(EventsError::reading)?;
        Ok(Self {
            socket,
            stage: Stage::Opening,
        })
    }

    /// The next frame, or `None` after a reset or once the hub closed the stream.
    pub async fn next(&mut self) -> Result<Option<DeviceEvent>, EventsError> {
        let before = std::mem::replace(&mut self.stage, Stage::Ended);
        let (event, after) = self.read(before).await?;
        self.stage = after;
        Ok(event)
    }

    async fn read(
        &mut self,
        mut stage: Stage,
    ) -> Result<(Option<DeviceEvent>, Stage), EventsError> {
        if stage == Stage::Ended {
            return Ok((None, Stage::Ended));
        }
        loop {
            let patience = if stage == Stage::Streaming {
                QUIET
            } else {
                REPLY
            };
            let received = self
                .socket
                .receive_within(patience)
                .await
                .map_err(EventsError::reading)?;
            match received {
                Reception::Message(WebSocketMessage::Text(text)) => {
                    let event = frame(&text).ok_or(EventsError::InvalidFrame)?;
                    return match event {
                        DeviceEvent::Event { .. } if stage == Stage::Opening => {
                            Err(EventsError::InvalidFrame)
                        }
                        DeviceEvent::Reset { .. } => Ok((Some(event), Stage::Ended)),
                        event => Ok((Some(event), Stage::Streaming)),
                    };
                }
                Reception::Message(WebSocketMessage::Binary(_)) => {
                    return Err(EventsError::InvalidFrame);
                }
                Reception::Message(WebSocketMessage::Ping(_) | WebSocketMessage::Pong(_)) => {
                    if stage == Stage::Probing {
                        stage = Stage::Streaming;
                    }
                }
                Reception::Closed if stage == Stage::Opening => return Err(EventsError::Refused),
                Reception::Closed => return Ok((None, Stage::Ended)),
                Reception::Quiet if stage == Stage::Streaming => {
                    self.socket.ping(b"").await.map_err(EventsError::reading)?;
                    stage = Stage::Probing;
                }
                Reception::Quiet => return Err(EventsError::TimedOut),
            }
        }
    }

    /// Ends the stream with an orderly close, within the WebSocket's own deadline.
    pub async fn close(self) {
        let _ = self.socket.close().await;
    }
}
fn frame(text: &str) -> Option<DeviceEvent> {
    device_api::check_route_response_bytes(ROUTE, text.as_bytes())
        .then(|| serde_json::from_str(text).ok())
        .flatten()
}
