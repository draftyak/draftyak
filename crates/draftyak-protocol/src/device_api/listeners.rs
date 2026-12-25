//! The addresses an admin added for devices to connect to, and the removal of one.
use super::{is_text, shape, text};
use crate::statements::common::id;
use serde_json::Value;
use std::net::IpAddr;

/// One text for each address, so that two entries can't name the same listener. The reserved ::/8
/// is out except ::1: it holds "::" and the mapped, compatible and NAT64 forms of an IPv4 address.
fn unicast(address: &str) -> bool {
    match address.parse() {
        Ok(IpAddr::V4(ip)) => (1..224).contains(&ip.octets()[0]),
        Ok(IpAddr::V6(ip)) => {
            ip.to_string() == address
                && (ip.is_loopback() || (0x100..0xff00).contains(&ip.segments()[0]))
        }
        Err(_) => false,
    }
}

fn listener(value: &Value) -> bool {
    shape(value, &["id", "address", "port", "state", "reached"])
        && is_text(value, "id", id)
        && is_text(value, "address", unicast)
        && value["port"]
            .as_u64()
            .is_some_and(|port| (1024..=65_535).contains(&port))
        && ["listening", "denied", "address-missing", "in-use", "failed"]
            .contains(&text(value, "state"))
        && value["reached"].is_boolean()
}

pub(super) fn status(value: &Value) -> bool {
    shape(value, &["listeners"])
        && value["listeners"].as_array().is_some_and(|list| {
            list.len() <= 8
                && list.iter().enumerate().all(|(i, each)| {
                    listener(each)
                        && !list[..i].iter().any(|other| {
                            other["id"] == each["id"]
                                || (other["address"] == each["address"]
                                    && other["port"] == each["port"])
                        })
                })
        })
}

/// The removal's request and its answer both hold only the listener's id.
pub(super) fn removal(value: &Value) -> bool {
    shape(value, &["id"]) && is_text(value, "id", id)
}
