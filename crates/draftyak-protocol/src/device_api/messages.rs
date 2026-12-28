//! What the app fetches of one message without its page: the address of a link.
use super::{addresses, endpoint::host_and_path, is_text, shape};
use crate::statements::common::id;
use serde_json::Value;

/// The most links of one message that the hub gives a number.
pub const MESSAGE_LINKS_MAX: u64 = 512;
/// The most characters of a link's address.
pub const LINK_ADDRESS_MAX: usize = 4_096;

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

/// The URL standard's form of an `http` or `https` address. After the host only visible ASCII
/// stands, without the signs that no address may hold; the hub writes those as escapes.
fn link_address(text: &str) -> bool {
    text.len() <= LINK_ADDRESS_MAX
        && host_and_path(text).is_some_and(|(host, path)| {
            (addresses::ipv4(host) || addresses::ipv6(host) || name(host))
                && path
                    .bytes()
                    .all(|b| b.is_ascii_graphic() && !b"\"<>\\^`{|}".contains(&b))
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
