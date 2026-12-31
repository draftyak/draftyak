//! The one written form of an AI provider instance's endpoint, which review subjects name.
use super::addresses;
use crate::oauth_relay::check_port;

/// The host of an `http` or `https` address and what follows it from its first slash on. A port
/// stands only where it isn't the scheme's own.
pub(super) fn host_and_path(text: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = text.split_once("://")?;
    let standard = match scheme {
        "http" => "80",
        "https" => "443",
        _ => return None,
    };
    let (authority, path) = rest.split_at(rest.find('/')?);
    // A malformed port stays with the name, which then fits no host form.
    let (name, port) = match authority.rsplit_once(':') {
        Some((name, port)) if check_port(port) => (name, port),
        _ => (authority, ""),
    };
    (port != standard).then_some((name, path))
}

// A scheme, host, optional port and path. User information, a query and a fragment, which could
// each carry a key, have no place in the form, and nor does an escape.
pub(super) fn endpoint(text: &str) -> bool {
    text.len() <= 2048
        && host_and_path(text).is_some_and(|(name, path)| {
            addresses::host(name)
                && path
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@/".contains(&b))
                && !path
                    .split('/')
                    .any(|segment| segment == "." || segment == "..")
        })
}
