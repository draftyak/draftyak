//! The status of a recovery in progress and its cancellation.
use super::{is_text, safe, shape, text};
use crate::statements::common::id;
use serde_json::Value;

fn in_progress(value: &Value) -> bool {
    shape(
        value,
        &["id", "state", "startedAt", "remainingMs", "lapsesAt"],
    ) && is_text(value, "id", id)
        && safe(&value["startedAt"])
        && safe(&value["lapsesAt"])
        && value["lapsesAt"].as_u64() > value["startedAt"].as_u64()
        && value["remainingMs"]
            .as_u64()
            .is_some_and(|left| match text(value, "state") {
                "waiting" => (1..=86_400_000).contains(&left),
                "ready" => left == 0,
                _ => false,
            })
}

pub(super) fn status(value: &Value) -> bool {
    shape(value, &["recovery"]) && (value["recovery"].is_null() || in_progress(&value["recovery"]))
}

/// Names no recovery, so a device with an old view still stops the one in progress.
pub(super) fn cancel_request(value: &Value) -> bool {
    shape(value, &[])
}

pub(super) fn cancelled(value: &Value) -> bool {
    shape(value, &["cancelled"]) && value["cancelled"].is_boolean()
}
