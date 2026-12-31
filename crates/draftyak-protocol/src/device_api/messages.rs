//! What the app fetches of one message without its page: the address of a link, and the bytes of
//! an attachment in parts.
use super::{
    addresses,
    backup::{BACKUP_PART_BYTES, is_part, part_data},
    endpoint::host_and_path,
    is_text, shape,
};
use crate::statements::common::{id, sha};
use serde_json::Value;

/// The most links of one message that the hub gives a number.
pub const MESSAGE_LINKS_MAX: u64 = 512;
/// The most characters of a link's address.
pub const LINK_ADDRESS_MAX: usize = 4_096;
/// Every part of an attachment but its last holds exactly this many bytes, as in a backup.
pub const ATTACHMENT_PART_BYTES: u64 = BACKUP_PART_BYTES;
/// The most bytes of an attachment: 35 MiB, as many as the largest message that the hub reads.
pub const ATTACHMENT_MAX_BYTES: u64 = 36_700_160;

/// Labels of lower-case letters, digits, hyphens and underscores, with or without a final dot. The
/// last one is no number, or a URL parser would read the name as an IPv4 address.
fn name(host: &str) -> bool {
    let name = host.strip_suffix('.').unwrap_or(host);
    name.len() <= 253
        && !addresses::ends_in_number(name)
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && label
                    .bytes()
                    .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
        })
}

/// A path segment that a URL parser resolves: `.` or `..`, each dot also as `%2e`.
fn is_dots(segment: &str) -> bool {
    matches!(
        segment.to_ascii_lowercase().replace("%2e", ".").as_str(),
        "." | ".."
    )
}

/// The URL standard's form of an `http` or `https` address. After the host only visible ASCII
/// stands, without the signs that no address may hold; the hub writes those as escapes. The
/// standard itself escapes an apostrophe in a query.
fn link_address(text: &str) -> bool {
    text.len() <= LINK_ADDRESS_MAX
        && host_and_path(text).is_some_and(|(host, rest)| {
            let before = rest.split_once('#').map_or(rest, |(before, _)| before);
            let (path, query) = before.split_once('?').unwrap_or((before, ""));
            (addresses::ipv4(host) || addresses::ipv6(host) || name(host))
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_graphic() && !b"\"<>\\^`{|}".contains(&b))
                && !path.split('/').any(is_dots)
                && !query.contains('\'')
        })
}

fn names_a_link(value: &Value) -> bool {
    is_text(value, "messageId", id)
        && value["link"]
            .as_u64()
            .is_some_and(|link| (1..=MESSAGE_LINKS_MAX).contains(&link))
}

pub(super) fn link_request(value: &Value) -> bool {
    shape(value, &["messageId", "link"]) && names_a_link(value)
}

pub(super) fn link(value: &Value) -> bool {
    shape(value, &["messageId", "link", "address"])
        && names_a_link(value)
        && is_text(value, "address", link_address)
}

/// Whether `answer` gives the address of exactly the link that `request` asked for.
pub fn check_message_link(answer: &Value, request: &Value) -> bool {
    link(answer)
        && link_request(request)
        && answer["messageId"] == request["messageId"]
        && answer["link"] == request["link"]
}

fn names_a_part(value: &Value) -> bool {
    is_text(value, "messageId", id)
        && is_text(value, "sha256", sha)
        && value["offset"].as_u64().is_some_and(|offset| {
            offset < ATTACHMENT_MAX_BYTES && offset.is_multiple_of(ATTACHMENT_PART_BYTES)
        })
}

pub(super) fn part_request(value: &Value) -> bool {
    shape(value, &["messageId", "sha256", "offset"]) && names_a_part(value)
}

/// The decoded data of a strict part.
fn attachment_part(value: &Value) -> Option<Vec<u8>> {
    if !shape(value, &["messageId", "sha256", "offset", "data"]) || !names_a_part(value) {
        return None;
    }
    part_data(value)
}

pub(super) fn part(value: &Value) -> bool {
    attachment_part(value).is_some()
}

/// Whether `part` is exactly what `request` asked of an attachment with `size` bytes.
pub fn check_attachment_part(part: &Value, request: &Value, size: u64) -> bool {
    let (Some(data), Some(offset)) = (attachment_part(part), request["offset"].as_u64()) else {
        return false;
    };
    part_request(request)
        && size <= ATTACHMENT_MAX_BYTES
        && part["messageId"] == request["messageId"]
        && part["sha256"] == request["sha256"]
        && part["offset"] == request["offset"]
        // Nothing is asked at the end. Only an empty attachment has a part without bytes.
        && (offset < size || size == 0)
        && is_part(&data, offset, size)
}
