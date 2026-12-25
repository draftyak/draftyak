//! One outbox item as the hub answered it, checked before anything from it is shown: strict bytes,
//! recomputed hashes, the item that was asked for and the hub this device has pinned.

use std::fmt;

use draftyak_protocol::{
    device_api,
    flags::{Flag, FlagCode, Severity, flags_hash, required_ack_codes},
    hub_runtime::{SchedulingStatus, parse_scheduling_status},
    jcs::parse_strict,
    schedule::{check_local_wall_time, render_local_wall_time},
    snapshot::{Schedule, SendSnapshotV1, check_current_send_snapshot, content_hash, send_window},
};
use serde_json::Value;

pub mod revisions;

use revisions::History;

/// Why an item can't be shown for approval. Nothing from a refused item is kept.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// The hub couldn't be asked or answered with an error.
    Unavailable,
    NotFound,
    StatusInvalid,
    NotPermitted,
    TooLarge,
    Invalid,
    ContentMismatch,
    FlagsMismatch,
    ItemMismatch,
    HubMismatch,
    Unsupported,
    TimeUnsupported,
    RevisionsInvalid,
    RevisionMismatch,
    TooManyFlags,
    TooManyLinks,
    /// The finished view doesn't spell the message.
    RenderMismatch,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "REVIEW_UNAVAILABLE",
            Self::NotFound => "REVIEW_NOT_FOUND",
            Self::StatusInvalid => "REVIEW_STATUS_INVALID",
            Self::NotPermitted => "REVIEW_NOT_PERMITTED",
            Self::TooLarge => "REVIEW_TOO_LARGE",
            Self::Invalid => "REVIEW_INVALID",
            Self::ContentMismatch => "REVIEW_CONTENT_MISMATCH",
            Self::FlagsMismatch => "REVIEW_FLAGS_MISMATCH",
            Self::ItemMismatch => "REVIEW_ITEM_MISMATCH",
            Self::HubMismatch => "REVIEW_HUB_MISMATCH",
            Self::Unsupported => "REVIEW_UNSUPPORTED",
            Self::TimeUnsupported => "REVIEW_TIME_UNSUPPORTED",
            Self::RevisionsInvalid => "REVIEW_REVISIONS_INVALID",
            Self::RevisionMismatch => "REVIEW_REVISION_MISMATCH",
            Self::TooManyFlags => "REVIEW_TOO_MANY_FLAGS",
            Self::TooManyLinks => "REVIEW_TOO_MANY_LINKS",
            Self::RenderMismatch => "REVIEW_RENDER_MISMATCH",
        }
    }

    pub fn explanation(self) -> &'static str {
        match self {
            Self::Unavailable => "The hub didn't answer.",
            Self::NotFound => "The hub doesn't have this message.",
            Self::StatusInvalid => "The hub's status couldn't be read.",
            Self::NotPermitted => "This device may not approve messages on this hub.",
            Self::TooLarge => "The hub's answer is larger than a review may be.",
            Self::Invalid => "The hub's answer isn't a valid review.",
            Self::ContentMismatch => "The message doesn't match its hash.",
            Self::FlagsMismatch => "The flags don't match their hash.",
            Self::ItemMismatch => "The hub answered with a different message.",
            Self::HubMismatch => "The message belongs to a different hub or an earlier hub state.",
            Self::Unsupported => "This version can't show exactly what would be sent.",
            Self::TimeUnsupported => "The send time can't be shown in its time zone.",
            Self::RevisionsInvalid => "The draft's saved versions couldn't be read.",
            Self::RevisionMismatch => "The draft's saved versions don't match the message.",
            Self::TooManyFlags => "The message has more flags than a review may show.",
            Self::TooManyLinks => "The message links to more hosts than a review may show.",
            Self::RenderMismatch => "This window couldn't show the message exactly.",
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for Refusal {}

/// The hub's answers for one item, as received over the pinned connection.
#[derive(Clone, Copy, Debug)]
pub struct Fetched<'a> {
    /// `GET /device/v1/status`
    pub status: &'a [u8],
    /// `GET /device/v1/outbox/<id>/snapshot`
    pub review: &'a [u8],
    /// `GET /device/v1/scheduling`, when it answered.
    pub scheduling: Option<&'a [u8]>,
    /// The draft's saved revisions up to the frozen one; see [`revisions`]. No device route
    /// carries them yet.
    pub revisions: Option<&'a [u8]>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReviewFlag {
    pub code: FlagCode,
    pub severity: Severity,
    pub detail: Option<String>,
}

/// A checked item. It is immutable and never leaves this process except as a rendering.
pub struct Review {
    value: Value,
    snapshot: SendSnapshotV1,
    flags: Vec<ReviewFlag>,
    required_acks: Vec<FlagCode>,
    expires_at: u64,
    history: History,
    scheduling: Option<SchedulingStatus>,
    test_upstreams: bool,
    local_time_matches: bool,
}

impl fmt::Debug for Review {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Review")
            .field("content_hash", &self.content_hash())
            .finish_non_exhaustive()
    }
}

struct DeviceStatus {
    epoch: u64,
    test_upstreams: bool,
}

fn device_status(bytes: &[u8]) -> Result<DeviceStatus, Refusal> {
    if !device_api::check_route_response_bytes("status", bytes) {
        return Err(Refusal::StatusInvalid);
    }
    let value = parse_strict(bytes).map_err(|_| Refusal::StatusInvalid)?;
    let approves = value["capabilities"]
        .as_array()
        .is_some_and(|held| held.iter().any(|capability| capability == "approve"));
    if value["confirmed"] != true || !approves {
        return Err(Refusal::NotPermitted);
    }
    Ok(DeviceStatus {
        epoch: value["epoch"].as_u64().ok_or(Refusal::StatusInvalid)?,
        test_upstreams: value["testUpstreams"] != false,
    })
}

/// The retained email and chat sends. A template render, an unstated sharing fact or a file on a
/// chat message has no exact rendering here.
fn supported(snapshot: &SendSnapshotV1) -> bool {
    snapshot.render().is_none()
        && check_current_send_snapshot(snapshot)
        && (snapshot.chat().is_none() || snapshot.attachments().is_empty())
}

/// Whether the written local time is the instant's own. Every instant to be shown must have a
/// calendar form, and the zone must be in the bundled database.
fn local_time_matches(snapshot: &SendSnapshotV1, expires_at: u64) -> Result<bool, Refusal> {
    let latest = send_window(snapshot, 0).map_err(|_| Refusal::TimeUnsupported)?;
    for instant in [latest.deliver_by, expires_at] {
        render_local_wall_time(instant, "UTC").map_err(|_| Refusal::TimeUnsupported)?;
    }
    match snapshot.schedule() {
        Schedule::Now {} => Ok(true),
        Schedule::At {
            not_before,
            zone,
            local_wall_time,
            ..
        } => check_local_wall_time(*not_before, zone, local_wall_time)
            .map_err(|_| Refusal::TimeUnsupported),
    }
}

impl Review {
    /// Checks the answers for the item `outbox`, asked of the hub pinned as `hub`.
    pub fn check(outbox: &str, hub: &str, fetched: &Fetched<'_>) -> Result<Self, Refusal> {
        let status = device_status(fetched.status)?;
        if !device_api::check_route_length("send-review", "response", fetched.review.len()) {
            return Err(Refusal::TooLarge);
        }
        let value = parse_strict(fetched.review).map_err(|_| Refusal::Invalid)?;
        let snapshot: SendSnapshotV1 =
            serde_json::from_value(value["snapshot"].clone()).map_err(|_| Refusal::Invalid)?;
        let flags: Vec<Flag> =
            serde_json::from_value(value["flags"].clone()).map_err(|_| Refusal::Invalid)?;
        if value["contentHash"] != content_hash(&snapshot).map_err(|_| Refusal::Invalid)? {
            return Err(Refusal::ContentMismatch);
        }
        if value["flagsHash"] != flags_hash(&flags).map_err(|_| Refusal::Invalid)? {
            return Err(Refusal::FlagsMismatch);
        }
        if !device_api::check_schema("SendReview", &value) {
            return Err(Refusal::Invalid);
        }
        if value["id"] != outbox || snapshot.outbox() != outbox {
            return Err(Refusal::ItemMismatch);
        }
        if snapshot.hub() != hub || snapshot.epoch() != status.epoch {
            return Err(Refusal::HubMismatch);
        }
        if !supported(&snapshot) {
            return Err(Refusal::Unsupported);
        }
        let expires_at = value["expiresAt"].as_u64().ok_or(Refusal::Invalid)?;
        let local_time_matches = local_time_matches(&snapshot, expires_at)?;
        let history = History::check(fetched.revisions, &snapshot)?;
        let required_acks = required_ack_codes(&flags).map_err(|_| Refusal::Invalid)?;
        let flags = flags
            .iter()
            .enumerate()
            .map(|(index, flag)| ReviewFlag {
                code: flag.code(),
                severity: flag.severity(),
                detail: value["flags"][index]["detail"].as_str().map(str::to_owned),
            })
            .collect();
        Ok(Self {
            value,
            snapshot,
            flags,
            required_acks,
            expires_at,
            history,
            scheduling: fetched.scheduling.and_then(parse_scheduling_status),
            test_upstreams: status.test_upstreams,
            local_time_matches,
        })
    }

    /// The answer itself, for `device_api::check_challenge`.
    pub fn value(&self) -> &Value {
        &self.value
    }

    pub fn snapshot(&self) -> &SendSnapshotV1 {
        &self.snapshot
    }

    pub fn content_hash(&self) -> &str {
        self.text("contentHash")
    }

    pub fn flags_hash(&self) -> &str {
        self.text("flagsHash")
    }

    pub fn flags(&self) -> &[ReviewFlag] {
        &self.flags
    }

    /// The codes an approval must acknowledge, sorted and unique.
    pub fn required_acks(&self) -> &[FlagCode] {
        &self.required_acks
    }

    pub fn state(&self) -> &str {
        self.text("state")
    }

    pub fn state_reason(&self) -> Option<&str> {
        self.value["stateReason"].as_str()
    }

    pub fn required_users(&self) -> usize {
        self.value["requiredUsers"].as_array().map_or(0, Vec::len)
    }

    /// When the request for approval ends, in UTC milliseconds.
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }

    pub fn history(&self) -> &History {
        &self.history
    }

    /// `None` when the hub gave no readable answer.
    pub fn scheduling(&self) -> Option<SchedulingStatus> {
        self.scheduling
    }

    pub fn test_upstreams(&self) -> bool {
        self.test_upstreams
    }

    /// Whether the snapshot's written local time is the time its instant has in its zone.
    pub fn local_time_matches(&self) -> bool {
        self.local_time_matches
    }

    fn text(&self, member: &str) -> &str {
        self.value[member].as_str().unwrap_or_default()
    }
}

#[cfg(test)]
pub(crate) mod tests;
