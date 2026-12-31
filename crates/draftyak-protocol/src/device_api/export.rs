//! Delivery of an export's encrypted files, in parts, to the device that signed its operation.
use super::{
    backup::{BACKUP_PART_BYTES, is_part, part_data},
    is_text, safe, shape, text,
};
use crate::statements::common::{id, sha};
use serde_json::Value;

/// Every part of an export's file but its last holds exactly this many bytes, as in a backup.
pub const EXPORT_PART_BYTES: u64 = BACKUP_PART_BYTES;
/// The most bytes in each file: 1 GiB before encryption, and 1 MiB for what encryption adds.
pub const EXPORT_FILE_MAX_BYTES: u64 = 1_074_790_400;
/// The files of a mail account, in the order their parts are fetched.
const MAIL_FILES: &[&str] = &["mbox", "metadata"];
/// The one file of a chat account.
const CHAT_FILES: &[&str] = &["messages"];

fn files(value: &Value, kinds: &[&str]) -> bool {
    value.as_array().is_some_and(|files| {
        files.len() == kinds.len()
            && files.iter().zip(kinds).all(|(each, kind)| {
                shape(each, &["file", "byteLength", "sha256"])
                    && each["file"] == *kind
                    && each["byteLength"]
                        .as_u64()
                        .is_some_and(|length| (1..=EXPORT_FILE_MAX_BYTES).contains(&length))
                    && is_text(each, "sha256", sha)
            })
    })
}

/// How many messages, and how many of them with a stored body, so never more.
fn counts(value: &Value) -> bool {
    safe(&value["messages"])
        && safe(&value["bodies"])
        && value["bodies"].as_u64() <= value["messages"].as_u64()
}

pub(super) fn status(value: &Value) -> bool {
    is_text(value, "id", id)
        && is_text(value, "device", id)
        && match text(value, "state") {
            "preparing" => {
                shape(value, &["state", "id", "device", "messages", "bodies"]) && counts(value)
            }
            "ready" => {
                shape(
                    value,
                    &[
                        "state",
                        "id",
                        "device",
                        "messages",
                        "bodies",
                        "files",
                        "remainingMs",
                    ],
                ) && counts(value)
                    && (files(&value["files"], MAIL_FILES)
                        // Every stored message of a chat account has its body.
                        || files(&value["files"], CHAT_FILES)
                            && value["bodies"].as_u64() == value["messages"].as_u64())
                    && value["remainingMs"]
                        .as_u64()
                        .is_some_and(|left| (1..=3_600_000).contains(&left))
            }
            "failed" => {
                shape(value, &["state", "id", "device", "reason"])
                    && ["recipient", "limit", "cancelled", "unavailable"]
                        .contains(&text(value, "reason"))
            }
            _ => false,
        }
}

fn names_a_part(value: &Value) -> bool {
    let file = &text(value, "file");
    is_text(value, "id", id)
        && (MAIL_FILES.contains(file) || CHAT_FILES.contains(file))
        && safe(&value["offset"])
}

pub(super) fn part_request(value: &Value) -> bool {
    shape(value, &["id", "file", "offset"]) && names_a_part(value)
}

/// The decoded data of a strict part, which names its file: at one offset, parts of two files look
/// alike.
fn export_part(value: &Value) -> Option<Vec<u8>> {
    if !shape(value, &["id", "file", "offset", "data"]) || !names_a_part(value) {
        return None;
    }
    part_data(value)
}

pub(super) fn part(value: &Value) -> bool {
    export_part(value).is_some()
}

/// Whether a strict status can be that of an account of this channel.
fn of_channel(status: &Value, channel: &str) -> bool {
    let holds = |kinds| status["state"] != "ready" || files(&status["files"], kinds);
    match channel {
        "email" => holds(MAIL_FILES),
        "chat" => holds(CHAT_FILES) && status["bodies"].as_u64() == status["messages"].as_u64(),
        _ => false,
    }
}

/// Whether `status` is the export of this operation, made for this device, and of an account of
/// the channel that the operation's record names.
pub fn check_export_status(status: &Value, context: &Value) -> bool {
    self::status(status)
        && shape(context, &["operation", "device", "channel"])
        && status["id"] == context["operation"]
        && status["device"] == context["device"]
        && of_channel(status, text(context, "channel"))
}

/// Whether `part` is exactly what `request` asked of the ready export `status`, which was checked
/// before.
pub fn check_export_part(part: &Value, request: &Value, status: &Value) -> bool {
    let Some(data) = export_part(part) else {
        return false;
    };
    if !part_request(request) || !self::status(status) || status["state"] != "ready" {
        return false;
    }
    let whole = status["files"]
        .as_array()
        .and_then(|files| files.iter().find(|each| each["file"] == request["file"]));
    let (Some(offset), Some(length)) = (
        request["offset"].as_u64(),
        whole.and_then(|each| each["byteLength"].as_u64()),
    ) else {
        return false;
    };
    status["id"] == request["id"]
        && part["id"] == request["id"]
        && part["file"] == request["file"]
        && part["offset"] == request["offset"]
        // Only the last file is asked for at its end: the first part of `metadata` follows `mbox`.
        && (offset < length || request["file"] != "mbox")
        && is_part(&data, offset, length)
}
