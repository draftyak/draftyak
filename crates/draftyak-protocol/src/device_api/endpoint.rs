//! The one written form of an AI provider instance's endpoint, which review subjects name.
use super::addresses;
use crate::oauth_relay::check_port;

// A scheme, host, optional port and path. User information, a query and a fragment, which could
// each carry a key, have no place in the form, and nor does an escape.
pub(super) fn endpoint(text: &str) -> bool {
    let Some((scheme, rest)) = text.split_once("://") else {
        return false;
    };
    let standard = match scheme {
        "http" => "80",
        "https" => "443",
        _ => return false,
    };
    let Some(slash) = rest.find('/') else {
        return false;
    };
    let (authority, path) = rest.split_at(slash);
    // A malformed port stays with the name, which then fits no host form.
    let (name, port) = match authority.rsplit_once(':') {
        Some((name, port)) if check_port(port) => (name, port),
        _ => (authority, ""),
    };
    text.len() <= 2048
        && port != standard
        && addresses::host(name)
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@/".contains(&b))
        && !path
            .split('/')
            .any(|segment| segment == "." || segment == "..")
}
