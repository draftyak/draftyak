//! Addresses and hosts with the facts that tell a look-alike from the real one.

use std::net::IpAddr;

use draftyak_protocol::flags::FlagCode;
use serde::Serialize;

use super::{flag_label, text::Text, text::code_point};
use crate::approval::{snapshot::ReviewFlag, time::Tone};

/// Letters named in one badge.
const MAX_NAMED: usize = 8;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Badge {
    pub tone: Tone,
    pub label: String,
}

impl Badge {
    pub fn info(label: impl Into<String>) -> Self {
        Self {
            tone: Tone::Info,
            label: label.into(),
        }
    }

    pub fn warning(label: impl Into<String>) -> Self {
        Self {
            tone: Tone::Warning,
            label: label.into(),
        }
    }
}

/// A host in the ASCII form the network uses.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Host {
    pub ascii: String,
    /// How an international name displays, when it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decoded: Option<Text>,
    pub badges: Vec<Badge>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Person {
    pub address: Text,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decoded: Option<Text>,
    pub badges: Vec<Badge>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Alphabet {
    Latin,
    Greek,
    Cyrillic,
    Armenian,
    Cherokee,
    EastAsian,
    Other,
}

fn alphabet(ch: char) -> Option<Alphabet> {
    if !ch.is_alphabetic() {
        return None;
    }
    Some(match u32::from(ch) {
        0x00..=0x2af
        | 0x1d00..=0x1dbf
        | 0x1e00..=0x1eff
        | 0x2c60..=0x2c7f
        | 0xa720..=0xa7ff
        | 0xab30..=0xab6f
        | 0xff21..=0xff5a => Alphabet::Latin,
        0x370..=0x3ff | 0x1f00..=0x1fff => Alphabet::Greek,
        0x400..=0x52f | 0x1c80..=0x1c8f | 0x2de0..=0x2dff | 0xa640..=0xa69f => Alphabet::Cyrillic,
        0x530..=0x58f => Alphabet::Armenian,
        0x13a0..=0x13ff | 0xab70..=0xabbf => Alphabet::Cherokee,
        0x1100..=0x11ff
        | 0x3005..=0x3007
        | 0x3040..=0x312f
        | 0x3130..=0x318f
        | 0x31a0..=0x9fff
        | 0xa960..=0xa97f
        | 0xac00..=0xd7ff
        | 0xf900..=0xfaff
        | 0x20000..=0x3ffff => Alphabet::EastAsian,
        _ => Alphabet::Other,
    })
}

/// Whether one dot-separated part mixes alphabets, as in a Latin word with one Cyrillic letter.
pub fn mixes_alphabets(name: &str) -> bool {
    name.split('.').any(|part| {
        let mut alphabets = part.chars().filter_map(alphabet);
        alphabets
            .next()
            .is_some_and(|first| alphabets.any(|other| other != first))
    })
}

/// Describes a host already in its canonical ASCII form.
pub fn host(ascii: &str) -> Host {
    let mut badges = Vec::new();
    let bare = ascii.trim_start_matches('[').trim_end_matches(']');
    if bare.parse::<IpAddr>().is_ok() {
        badges.push(Badge::warning("Numeric address"));
    }
    let international = ascii.split('.').any(|label| label.starts_with("xn--"));
    let decoded = international.then(|| {
        let (decoded, valid) = idna::domain_to_unicode(ascii);
        badges.push(Badge::warning(if valid.is_ok() {
            "International name"
        } else {
            "Invalid international name"
        }));
        if mixes_alphabets(&decoded) {
            badges.push(Badge::warning("Mixed alphabets"));
        }
        Text::line(&decoded)
    });
    Host {
        ascii: ascii.to_owned(),
        decoded,
        badges,
    }
}

/// An address with its host's facts and the flags that name exactly this address.
pub fn person(address: &str, flags: &[ReviewFlag]) -> Person {
    let (local, domain) = address.rsplit_once('@').unwrap_or((address, ""));
    let mut badges: Vec<Badge> = flags
        .iter()
        .filter(|flag| {
            matches!(
                flag.code,
                FlagCode::NewRecipient
                    | FlagCode::RecipientAddedByAgent
                    | FlagCode::ReplyToRedirect
                    | FlagCode::AgentInsertedContact
            ) && flag.detail.as_deref() == Some(address)
        })
        .map(|flag| Badge::warning(flag_label(flag.code)))
        .collect();
    let host = host(domain);
    badges.extend(host.badges);
    if !local.is_ascii() {
        let mut points: Vec<String> = Vec::new();
        for ch in local.chars().filter(|ch| !ch.is_ascii()) {
            let point = code_point(ch);
            if !points.contains(&point) {
                points.push(point);
            }
        }
        let more = if points.len() > MAX_NAMED {
            " and more"
        } else {
            ""
        };
        points.truncate(MAX_NAMED);
        badges.push(Badge::warning(format!(
            "Unusual letters: {}{more}",
            points.join(", ")
        )));
        if mixes_alphabets(local) {
            badges.push(Badge::warning("Mixed alphabets in the name"));
        }
    }
    Person {
        address: Text::line(address),
        decoded: host
            .decoded
            .map(|decoded| Text::line(&format!("{local}@{}", decoded.source()))),
        badges,
    }
}
