//! Revoking one device: the request with its PIN and the hub's answer.
use super::{is_text, pin, safe, shape};
use crate::statements::common::id;
use serde_json::Value;

pub(super) fn request(value: &Value) -> bool {
    shape(value, &["device", "pin"]) && is_text(value, "device", id) && is_text(value, "pin", pin)
}

/// `reapproval` counts the messages that need approval again; only a new revocation returns any.
pub(super) fn answer(value: &Value) -> bool {
    shape(value, &["revoked", "reapproval"])
        && safe(&value["reapproval"])
        && (value["revoked"] == true || (value["revoked"] == false && value["reapproval"] == 0))
}
