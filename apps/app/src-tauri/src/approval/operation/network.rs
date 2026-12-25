//! Where devices reach the hub: one more address that it opens, and the addresses that its new
//! pairing codes name.

use std::net::IpAddr;

use serde_json::Value;

use super::{fact, marks, noted, record::Record};
use crate::approval::{
    panel::{Block, Fact, Tone},
    render::people,
};

/// As many as one code carries.
const ORDER: [&str; 8] = [
    "First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth",
];

fn host(address: &str) -> &str {
    address
        .rsplit_once(':')
        .map_or(address, |(host, _port)| host)
}

fn ip(address: &str) -> Option<IpAddr> {
    let host = host(address);
    host.strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host)
        .parse()
        .ok()
}

/// Whether only programs on the hub's own computer can reach `address`.
pub(crate) fn local_only(address: &str) -> bool {
    match ip(address) {
        Some(ip) => ip.is_loopback(),
        None => host(address) == "localhost" || host(address).ends_with(".localhost"),
    }
}

fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_private(),
        IpAddr::V6(ip) => ip.is_unique_local(),
    }
}

/// Every address of a list, or that there is none.
fn listed(label: &'static str, addresses: &[Value]) -> Option<Vec<Fact>> {
    if addresses.is_empty() {
        return Some(vec![fact(label, "None")]);
    }
    addresses
        .iter()
        .map(|address| Some(fact(label, address.as_str()?)))
        .collect()
}

pub(super) fn open_address(subject: &Record) -> Option<Vec<Block>> {
    let address = subject.text("address");
    let ip = ip(address)?;
    let (tone, reach) = if ip.is_loopback() {
        (
            Tone::Info,
            "Only programs on the hub's own computer can use this address. No other device can.",
        )
    } else if is_private(ip) {
        (
            Tone::Info,
            "This is an address of a private network, such as at home or in an office. Every \
             device in that network can try to connect here. The hub lets in only the ones that \
             you paired.",
        )
    } else {
        (
            Tone::Warning,
            "This isn't an address of a home or office network, so devices anywhere may be able to \
             try to connect here. The hub lets in only the ones that you paired.",
        )
    };
    let mut facts = vec![fact("New address", address)];
    facts.extend(listed("Added so far", subject.list("current"))?);
    Some(vec![
        Block::Text {
            text: "The hub also waits for devices at this address from now on, until you remove \
                   it."
            .into(),
        },
        Block::Facts { facts },
        Block::Notice {
            tone,
            text: reach.into(),
        },
    ])
}

/// One address of a code. A name can look like another one, so its marks stand beside it.
fn place(label: &'static str, address: &str) -> Vec<Fact> {
    if local_only(address) {
        return vec![noted(label, address, "Only on the hub's own computer")];
    }
    if ip(address).is_some() {
        return vec![fact(label, address)];
    }
    let host = people::host(host(address));
    let mut facts = vec![Fact {
        note: marks(&host.badges),
        ..fact(label, address)
    }];
    facts.extend(host.decoded.map(|value| Fact {
        label: "Its name as it displays",
        value,
        note: None,
    }));
    facts
}

/// The names that stop working once `addresses` take the place of `current`. The hub answers to a
/// name only while it is in this list, and to an IP address for as long as it listens there.
fn leaving<'a>(current: &'a [Value], addresses: &[Value]) -> Vec<&'a str> {
    current
        .iter()
        .filter(|address| !addresses.contains(address))
        .filter_map(Value::as_str)
        .filter(|address| ip(address).is_none())
        .collect()
}

pub(super) fn code_addresses(subject: &Record) -> Option<Vec<Block>> {
    let (current, addresses) = (subject.list("current"), subject.list("addresses"));
    let mut facts = Vec::new();
    for (at, address) in addresses.iter().enumerate() {
        facts.extend(place(ORDER.get(at)?, address.as_str()?));
    }
    if addresses.is_empty() {
        facts.push(fact("From now on", "None"));
    }
    facts.extend(listed("So far", current)?);
    let leaving = leaving(current, addresses);
    facts.extend(leaving.iter().flat_map(|name| place("Stops working", name)));
    let (effect_tone, effect) = if leaving.is_empty() {
        (
            Tone::Info,
            "Codes that were made before and devices that are already paired stay as they are.",
        )
    } else {
        (
            Tone::Warning,
            "The hub stops answering to a name that leaves the list. Devices that use it can't \
             connect any more, and this computer may be one of them. They have to be paired again \
             with a new code, unless a device that still connects puts the name back. A code that \
             was made before and names it first doesn't work either.",
        )
    };
    let (text, tone, note) = if addresses.is_empty() {
        (
            "New pairing codes name none of these addresses any more.",
            Tone::Warning,
            "A code then only names the address at which the app that makes it reaches the hub. If \
             that app runs on the hub's own computer, no other device can use the code.",
        )
    } else {
        (
            "New pairing codes name these addresses. A device tries them in this order.",
            Tone::Info,
            "An address in a code lets nobody in without pairing.",
        )
    };
    Some(vec![
        Block::Text { text: text.into() },
        Block::Facts { facts },
        Block::Notice {
            tone: effect_tone,
            text: effect.into(),
        },
        Block::Notice {
            tone,
            text: note.into(),
        },
    ])
}
