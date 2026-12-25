//! What tells a host from one that only looks like it. The same facts and limits as on the page's
//! own view of a link, taken here from the address that is opened.

use std::net::{IpAddr, Ipv4Addr};

use url::{Host, Url};

const LOCAL_ENDINGS: [&str; 4] = [".localhost", ".local", ".internal", ".home.arpa"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Warning {
    MixedScripts,
    International,
    Number,
    Local,
    Port(u16),
    NotEncrypted,
}

impl Warning {
    pub fn text(self) -> String {
        match self {
            Self::MixedScripts => "This name mixes letters from different alphabets, a common way \
                 to imitate another site."
                .into(),
            Self::International => "This name has letters outside the English alphabet, so it can \
                 look like another site."
                .into(),
            Self::Number => "This address is a number instead of a name.".into(),
            Self::Local => "This address is on your own device or local network.".into(),
            Self::Port(port) => format!("This address uses an unusual port, {port}."),
            Self::NotEncrypted => "This page is not encrypted, so others on the network can read \
                 or change it."
                .into(),
        }
    }
}

/// The host of a web address, for a person to check.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Site {
    /// The form that a browser contacts.
    pub ascii: String,
    /// The same name in its own letters, only when it has some and leads back to `ascii`.
    pub own_letters: Option<String>,
    pub warnings: Vec<Warning>,
}

impl Site {
    pub(super) fn of(address: &Url) -> Self {
        let ascii = address.host_str().unwrap_or_default().to_owned();
        let mut warnings = Vec::new();
        let mut own_letters = None;
        if ascii.split('.').any(|label| label.starts_with("xn--")) {
            let (name, _) = idna::domain_to_unicode(&ascii);
            if name.split('.').any(mixes_scripts) {
                warnings.push(Warning::MixedScripts);
            }
            warnings.push(Warning::International);
            own_letters = leads_back(&name, &ascii).then_some(name);
        }
        let number = match address.host() {
            Some(Host::Ipv4(number)) => Some(IpAddr::V4(number)),
            Some(Host::Ipv6(number)) => Some(IpAddr::V6(number)),
            _ => None,
        };
        if number.is_some() {
            warnings.push(Warning::Number);
        }
        if number.map_or_else(|| is_local_name(&ascii), is_local_number) {
            warnings.push(Warning::Local);
        }
        warnings.extend(address.port().map(Warning::Port));
        if address.scheme() != "https" {
            warnings.push(Warning::NotEncrypted);
        }
        Self {
            ascii,
            own_letters,
            warnings,
        }
    }
}

fn is_local_name(name: &str) -> bool {
    let name = name.strip_suffix('.').unwrap_or(name);
    !name.contains('.') || LOCAL_ENDINGS.iter().any(|ending| name.ends_with(ending))
}

fn is_local_number(number: IpAddr) -> bool {
    let v4 = |number: Ipv4Addr| {
        let [first, second, ..] = number.octets();
        first == 0
            || number.is_loopback()
            || number.is_private()
            || number.is_link_local()
            || (first == 100 && second & 0xc0 == 64)
    };
    match number {
        IpAddr::V4(number) => v4(number),
        IpAddr::V6(number) => {
            number.is_unique_local()
                || number.is_unicast_link_local()
                // Also `::` and `::1`, which end in 0.0.0.0 and 0.0.0.1.
                || number.to_ipv4().is_some_and(v4)
        }
    }
}

/// A sign that only looks like a slash would make the name itself seem to end early, so a name in
/// its own letters has nothing but letters, marks and digits.
fn leads_back(name: &str, ascii: &str) -> bool {
    name.chars()
        .all(|ch| matches!(ch, '.' | '-') || is_letter_or_digit(ch) || is_mark(ch))
        && !name.split('.').any(imitates_a_sign)
        && idna::domain_to_ascii(name).is_ok_and(|back| back == ascii)
}

/// Between Latin letters or digits, some letters look like a sign which ends the name. In a name of
/// their own script they are ordinary.
fn imitates_a_sign(label: &str) -> bool {
    label.contains(|ch: char| ch.is_ascii_alphanumeric()) && label.contains(looks_like_a_sign)
}

/// Letters that can be taken for a slash, a colon or a question mark.
fn looks_like_a_sign(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x1c0..=0x1c1
            | 0x1c3
            | 0x241..=0x242
            | 0x294
            | 0x2d0..=0x2d1
            | 0x3033
            | 0x30ce
            | 0x4e36
            | 0x4e3f..=0x4e41
    )
}

fn is_letter_or_digit(ch: char) -> bool {
    // Letters in filled circles and squares are pictures.
    ch.is_alphanumeric() && !matches!(u32::from(ch), 0x1f130..=0x1f189)
}

/// The scripts that ordinarily share one name: Unicode TS 39, "highly restrictive".
const SHARED: [&[&str]; 3] = [
    &["Latin", "Han", "Hiragana", "Katakana"],
    &["Latin", "Han", "Bopomofo"],
    &["Latin", "Han", "Hangul"],
];

fn mixes_scripts(label: &str) -> bool {
    let mut found: Vec<&str> = label.chars().filter_map(script).collect();
    found.sort_unstable();
    found.dedup();
    found.len() > 1
        && !SHARED
            .iter()
            .any(|set| found.iter().all(|script| set.contains(script)))
}

/// The script of a letter, mark or digit that a host can hold, by block. One that every script uses
/// has none, and any other script counts as one more.
fn script(ch: char) -> Option<&'static str> {
    Some(match u32::from(ch) {
        0x30..=0x39
        | 0x2b9..=0x36f
        | 0x485..=0x486
        | 0x640
        | 0x64b..=0x655
        | 0x670
        | 0x951..=0x954
        | 0x1ab0..=0x1aff
        | 0x1cd0..=0x1cff
        | 0x1dc0..=0x1dff
        | 0x20d0..=0x20ff
        | 0x3006
        | 0x302a..=0x302d
        | 0x3031..=0x3035
        | 0x303c
        | 0x3099..=0x309a
        | 0x30fc
        | 0xfe20..=0xfe2d => return None,
        0x41..=0x5a
        | 0x61..=0x7a
        | 0xdf..=0x2b8
        | 0x1d00..=0x1d25
        | 0x1d2c..=0x1dbf
        | 0x1e00..=0x1eff
        | 0x2c60..=0x2c7f
        | 0xa722..=0xa787
        | 0xa78b..=0xa7ff
        | 0xab30..=0xab64
        | 0xab66..=0xab68 => "Latin",
        0x370..=0x3e1 | 0x3f0..=0x3ff | 0x1d26..=0x1d2a | 0x1f00..=0x1fff | 0xab65 => "Greek",
        0x400..=0x52f
        | 0x1c80..=0x1c8f
        | 0x1d2b
        | 0x2de0..=0x2dff
        | 0xa640..=0xa69f
        | 0xfe2e..=0xfe2f => "Cyrillic",
        0x530..=0x58f => "Armenian",
        0x590..=0x5ff | 0xfb1d..=0xfb4f => "Hebrew",
        0x600..=0x6ff | 0x750..=0x77f | 0x870..=0x8ff | 0xfb50..=0xfdff | 0xfe70..=0xfefe => {
            "Arabic"
        }
        0x780..=0x7bf => "Thaana",
        0x900..=0x97f | 0xa8e0..=0xa8ff => "Devanagari",
        0x980..=0x9ff => "Bengali",
        0xa00..=0xa7f => "Gurmukhi",
        0xa80..=0xaff => "Gujarati",
        0xb00..=0xb7f => "Oriya",
        0xb80..=0xbff => "Tamil",
        0xc00..=0xc7f => "Telugu",
        0xc80..=0xcff => "Kannada",
        0xd00..=0xd7f => "Malayalam",
        0xd80..=0xdff => "Sinhala",
        0xe00..=0xe7f => "Thai",
        0xe80..=0xeff => "Lao",
        0xf00..=0xfff => "Tibetan",
        0x1000..=0x109f | 0xa9e0..=0xa9ff | 0xaa60..=0xaa7f => "Myanmar",
        0x10a0..=0x10ff | 0x2d00..=0x2d2f => "Georgian",
        0x1100..=0x11ff | 0x302e..=0x302f | 0xa960..=0xa97f | 0xac00..=0xd7ff => "Hangul",
        0x1200..=0x139f | 0x2d80..=0x2ddf | 0xab01..=0xab2f => "Ethiopic",
        0x13a0..=0x13ff => "Cherokee",
        0x1780..=0x17ff => "Khmer",
        0x1800..=0x18af => "Mongolian",
        0x3041..=0x309f => "Hiragana",
        0x30a0..=0x30ff | 0x31f0..=0x31ff => "Katakana",
        0x3100..=0x312f | 0x31a0..=0x31bf => "Bopomofo",
        0x3005 | 0x3007 | 0x3021..=0x3029 | 0x303b | 0x3400..=0x9fff | 0xf900..=0xfaff => "Han",
        0x20000..=0x3ffff => "Han",
        _ if is_letter_or_digit(ch) => "another",
        _ => return None,
    })
}

/// The marks of those scripts that don't count as letters by themselves.
fn is_mark(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x300..=0x362
            | 0x483..=0x489
            | 0x591..=0x5af
            | 0x658
            | 0x6df..=0x6e0
            | 0x6ea..=0x6ec
            | 0x898..=0x8e1
            | 0x8ea..=0x954
            | 0x9bc..=0x9cd
            | 0x9fe..=0xa4d
            | 0xabc..=0xacd
            | 0xafd..=0xb55
            | 0xbcd
            | 0xc3c..=0xc4d
            | 0xcbc..=0xd4d
            | 0xdca
            | 0xe47..=0xe4e
            | 0xeba..=0xece
            | 0xf18..=0xf19
            | 0xf35
            | 0xf37
            | 0xf39
            | 0xf3e..=0xf84
            | 0xf86..=0xf87
            | 0xfc6
            | 0x1037..=0x103a
            | 0x135d..=0x135f
            | 0x17c9..=0x17d3
            | 0x17dd
            | 0x1ab0..=0x1aff
            | 0x1cd0..=0x1cd2
            | 0x1cd4..=0x1cf9
            | 0x1dc0..=0x1dff
            | 0x20d0..=0x20f0
            | 0x302a..=0x302f
            | 0x3099..=0x309a
            | 0xa66f..=0xa672
            | 0xa67c..=0xa67d
            | 0xa8e0..=0xa8f1
            | 0xfe20..=0xfe2f
    )
}

#[cfg(test)]
mod tests;
