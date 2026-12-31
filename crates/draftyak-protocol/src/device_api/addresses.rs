//! The two access kinds that decide where devices reach the hub: their review subjects and the
//! wanted values of their requests, checked member by member as the other admin subjects are.
//! An address is `spec/pairing-v1.md`'s `host:port` with one spelling only.
use super::shape;
use serde_json::Value;
use std::net::{Ipv4Addr, Ipv6Addr};

/// As many as one pairing code carries.
const MAX_ADDRESSES: usize = 8;

fn port(s: &str) -> Option<u16> {
    let plain = s.bytes().all(|b| b.is_ascii_digit()) && !s.starts_with('0');
    s.parse().ok().filter(|_| plain)
}

pub(super) fn ipv4(host: &str) -> bool {
    host.parse::<Ipv4Addr>()
        .is_ok_and(|ip| (1..=223).contains(&ip.octets()[0]))
}

// RFC 5952's form, no multicast, and of the reserved ::/8 only ::1: the rest of it holds "::", the
// IPv4-mapped and IPv4-compatible addresses and NAT64's well-known prefix.
pub(super) fn ipv6(host: &str) -> bool {
    let Some(text) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
        return false;
    };
    text.parse::<Ipv6Addr>().is_ok_and(|ip| {
        ip.to_string() == text && (ip.is_loopback() || (0x100..0xff00).contains(&ip.segments()[0]))
    })
}

// URL parsers read a last label of digits, or of 0x and hex digits, as IPv4.
pub(super) fn ends_in_number(host: &str) -> bool {
    let last = host.rsplit_once('.').map_or(host, |(_, last)| last);
    last.bytes().all(|b| b.is_ascii_digit())
        || last
            .strip_prefix("0x")
            .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn dns_name(host: &str) -> bool {
    let label = |s: &str| {
        (1..=63).contains(&s.len())
            && !s.starts_with('-')
            && !s.ends_with('-')
            && s.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    host.len() <= 253 && host.split('.').all(label) && !ends_in_number(host)
}

/// An IPv4 address, a bracketed IPv6 one or a DNS name, each in its one spelling.
pub(super) fn host(text: &str) -> bool {
    ipv4(text) || ipv6(text) || dns_name(text)
}

fn split(address: &str) -> Option<(&str, u16)> {
    let (host, number) = address.rsplit_once(':')?;
    Some((host, port(number)?))
}
fn ip_address(address: &str) -> bool {
    split(address).is_some_and(|(host, port)| port >= 1024 && (ipv4(host) || ipv6(host)))
}
fn any_address(address: &str) -> bool {
    split(address).is_some_and(|(name, _)| host(name))
}

fn list(value: &Value, max: usize, check: fn(&str) -> bool) -> bool {
    value.as_array().is_some_and(|list| {
        list.len() <= max
            && list
                .iter()
                .enumerate()
                .all(|(i, v)| v.as_str().is_some_and(check) && !list[..i].contains(v))
    })
}

/// One exact IP address and a port from 1024, never a name or every interface.
pub(super) fn bind(value: &Value) -> bool {
    value.as_str().is_some_and(ip_address)
}

/// The whole `advertisedAddresses` setting; empty when nothing is set.
pub(super) fn advertised(value: &Value) -> bool {
    list(value, MAX_ADDRESSES, any_address)
}

pub(super) fn bind_subject(value: &Value) -> bool {
    shape(value, &["current", "address"])
        && bind(&value["address"])
        && list(&value["current"], MAX_ADDRESSES - 1, ip_address)
        && !value["current"]
            .as_array()
            .is_some_and(|current| current.contains(&value["address"]))
}

pub(super) fn advertised_subject(value: &Value) -> bool {
    shape(value, &["current", "addresses"])
        && advertised(&value["current"])
        && advertised(&value["addresses"])
        && value["current"] != value["addresses"]
}
