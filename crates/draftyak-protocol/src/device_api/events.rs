//! What an app reads from the ID-only events of the stream.
use super::{event_frame, text};
use serde::Serialize;
use serde_json::Value;

/// The event kind of an approved send that can't go out for now.
pub const OUTBOX_HELD_EVENT: &str = "outbox.held";

/// What an `outbox.held` event is about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldSend {
    pub account_id: String,
    /// The outbox item, or none when the hold is on the whole account.
    pub outbox_id: Option<String>,
}

/// What an `outbox.held` event is about. Any other frame gives none: it is a change, no hold.
pub fn held_send(frame: &Value) -> Option<HeldSend> {
    if !event_frame(frame) || text(frame, "kind") != OUTBOX_HELD_EVENT {
        return None;
    }
    let id = |value: &Value| value.as_str().map(str::to_owned);
    match frame["ids"].as_array()?.as_slice() {
        [account] => Some(HeldSend {
            account_id: id(account)?,
            outbox_id: None,
        }),
        [account, outbox] => Some(HeldSend {
            account_id: id(account)?,
            outbox_id: Some(id(outbox)?),
        }),
        _ => None,
    }
}
