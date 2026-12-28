//! Delivery of a finished backup, in parts, to the device that signed its operation.
use super::{is_text, safe, shape, text};
use crate::{
    sign::base64url_decode,
    statements::common::{MAX_SAFE, id, sha},
};
use serde_json::Value;

/// Every part of a backup file but its last holds exactly this many bytes.
pub const BACKUP_PART_BYTES: u64 = 524_288;
/// `BACKUP_PART_BYTES` in unpadded base64url.
const DATA_CHARACTERS: usize = 699_051;

pub(super) fn file(value: &Value) -> bool {
    is_text(value, "id", id)
        && is_text(value, "device", id)
        && match text(value, "state") {
            "preparing" => shape(value, &["state", "id", "device"]),
            "ready" => {
                shape(
                    value,
                    &[
                        "state",
                        "id",
                        "device",
                        "byteLength",
                        "sha256",
                        "remainingMs",
                    ],
                ) && value["byteLength"]
                    .as_u64()
                    .is_some_and(|length| (1..=MAX_SAFE).contains(&length))
                    && is_text(value, "sha256", sha)
                    && value["remainingMs"]
                        .as_u64()
                        .is_some_and(|left| (1..=3_600_000).contains(&left))
            }
            _ => false,
        }
}

pub(super) fn part_request(value: &Value) -> bool {
    shape(value, &["id", "offset"]) && is_text(value, "id", id) && safe(&value["offset"])
}

/// The decoded data of a part, at most `BACKUP_PART_BYTES`.
pub(super) fn part_data(value: &Value) -> Option<Vec<u8>> {
    let data = value["data"].as_str()?;
    (data.len() <= DATA_CHARACTERS).then(|| base64url_decode(data))?
}

/// Whether `data` is exactly the part at `offset` of a file this long. At its end that is no bytes.
pub(super) fn is_part(data: &[u8], offset: u64, length: u64) -> bool {
    length.checked_sub(offset).is_some_and(|left| {
        (left == 0 || offset.is_multiple_of(BACKUP_PART_BYTES))
            && data.len() as u64 == left.min(BACKUP_PART_BYTES)
    })
}

/// The decoded data of a strict part.
fn backup_part(value: &Value) -> Option<Vec<u8>> {
    if !shape(value, &["id", "offset", "data"])
        || !is_text(value, "id", id)
        || !safe(&value["offset"])
    {
        return None;
    }
    part_data(value)
}

pub(super) fn part(value: &Value) -> bool {
    backup_part(value).is_some()
}

/// A cancellation's request and its answer, of a backup or an export, both hold only the
/// operation's id.
pub(super) fn cancellation(value: &Value) -> bool {
    shape(value, &["id"]) && is_text(value, "id", id)
}

/// Whether `file` is the one of this operation, made for this device.
pub fn check_backup_file(file: &Value, context: &Value) -> bool {
    self::file(file)
        && shape(context, &["operation", "device"])
        && file["id"] == context["operation"]
        && file["device"] == context["device"]
}

/// Whether `part` is exactly what `request` asked of the ready `file`, which was checked before.
pub fn check_backup_part(part: &Value, request: &Value, file: &Value) -> bool {
    let Some(data) = backup_part(part) else {
        return false;
    };
    if !part_request(request) || !self::file(file) || file["state"] != "ready" {
        return false;
    }
    let (Some(offset), Some(length)) = (request["offset"].as_u64(), file["byteLength"].as_u64())
    else {
        return false;
    };
    file["id"] == request["id"]
        && part["id"] == request["id"]
        && part["offset"] == request["offset"]
        && is_part(&data, offset, length)
}
