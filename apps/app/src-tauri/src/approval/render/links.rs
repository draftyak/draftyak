//! Every web link in what is sent, and every mail link in chat, by the host it really opens.
//!
//! The rules follow the hub's link flags: the characters it ignores are left out and closing
//! punctuation isn't part of a link. Chat markup such as `<address|label>` is read where it acts,
//! because the reader sees only its label there. Elsewhere it is plain text, and its label can be a
//! link too.

use std::collections::HashMap;

use draftyak_protocol::snapshot::SendSnapshotV1;
use serde::Serialize;
use url::Url;

use super::{
    live_markup,
    people::{Badge, Host, host},
    text::{Text, ignored},
};
use crate::approval::snapshot::Refusal;

/// The hub's own limit on different hosts in one message.
pub const MAX_HOSTS: usize = 512;
/// Links listed for one host; the rest are counted.
pub const MAX_LINKS_PER_HOST: usize = 20;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Place {
    Message,
    Footer,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Link {
    pub address: Text,
    /// What the reader sees in place of the address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<Text>,
    pub place: Place,
    pub badges: Vec<Badge>,
}

/// The links to one host. Without a host, the address is one this window can't read.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct LinkGroup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<Host>,
    pub links: Vec<Link>,
    pub more: usize,
}

const MAIL: &str = "mailto:";

struct Found<'a> {
    address: &'a str,
    label: Option<&'a str>,
}

fn starts_with(text: &str, prefix: &str) -> bool {
    text.as_bytes()
        .get(..prefix.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(prefix.as_bytes()))
}

fn is_web(address: &str) -> bool {
    starts_with(address, "http:") || starts_with(address, "https:")
}

fn is_mail(address: &str) -> bool {
    starts_with(address, MAIL)
}

/// The part of a raw match that is the address, without the punctuation that closes a sentence.
fn trimmed(raw: &str) -> &str {
    let address = raw.trim_end_matches(|ch| "),.;!?]}".contains(ch));
    // A closing bracket belongs to the address that opened it, as in a numeric host.
    if raw[address.len()..].starts_with(']') && address.contains('[') && !address.contains(']') {
        &raw[..=address.len()]
    } else {
        address
    }
}

/// `<address|label>` at the start of `text`, and its length.
fn markup(text: &str) -> Option<(Found<'_>, usize)> {
    let inner = text.strip_prefix('<')?;
    let end = inner.find(['<', '>', '\n'])?;
    if !inner[end..].starts_with('>') {
        return None;
    }
    let (address, label) = match inner[..end].split_once('|') {
        Some((address, label)) => (address, Some(label)),
        None => (&inner[..end], None),
    };
    let known = is_web(address) || is_mail(address);
    known.then_some((Found { address, label }, end + 2))
}

/// What a plain address can be read as. No host holds a bar, so one can end the address there, but
/// one before an `@` or in a path can also belong to it. Both count when they open different hosts.
fn readings(address: &str) -> Vec<&str> {
    let Some((first, _)) = address.split_once('|') else {
        return vec![address];
    };
    let own = |address: &str| Some(parsed(address)?.host_str()?.to_owned());
    let first = trimmed(first);
    match (own(first), own(address)) {
        (Some(_), None) => vec![first],
        (Some(one), Some(other)) if one != other => vec![first, address],
        _ => vec![address],
    }
}

fn find(text: &str, chat: bool, live: bool) -> Vec<Found<'_>> {
    let starts_address =
        |text: &str| is_web(text) || starts_with(text, "www.") || (chat && is_mail(text));
    let mut found = Vec::new();
    let (mut position, mut after_word) = (0, false);
    while let Some(ch) = text[position..].chars().next() {
        let rest = &text[position..];
        if live && let Some((link, length)) = markup(rest) {
            found.push(link);
            position += length;
            after_word = false;
            continue;
        }
        if starts_address(rest) && !(after_word && starts_with(rest, "www.")) {
            let mail = is_mail(rest);
            let end = rest
                .char_indices()
                .skip(1)
                .find(|&(at, ch)| {
                    ch.is_whitespace()
                        || "<>\"'".contains(ch)
                        || (ch == '|' && starts_address(&rest[at + 1..]))
                        || (mail && (is_web(&rest[at..]) || is_mail(&rest[at..])))
                })
                .map_or(rest.len(), |(at, _)| at);
            let address = trimmed(&rest[..end]);
            // A scheme alone opens nothing, but a colon can also follow `www.example`.
            let alone = address
                .split_once(':')
                .is_some_and(|(name, after)| after.is_empty() && !name.contains('.'));
            if !alone && address.len() > 4 {
                found.extend(readings(address).into_iter().map(|address| Found {
                    address,
                    label: None,
                }));
                // A mail address never hides a web address: a chat app can link that by itself.
                position += if mail { MAIL.len() } else { end };
                after_word = false;
                continue;
            }
        }
        after_word = ch.is_alphanumeric();
        position += ch.len_utf8();
    }
    found
}

fn parsed(address: &str) -> Option<Url> {
    let web = if is_mail(address) {
        let (_, domain) = address.split('?').next()?.rsplit_once('@')?;
        // A comma or semicolon ends a recipient.
        let host = domain.split([',', ';']).next()?;
        Url::parse(&format!("http://{host}"))
    } else if is_web(address) {
        Url::parse(address)
    } else {
        Url::parse(&format!("http://{address}"))
    };
    web.ok().filter(|url| url.has_host())
}

/// Whether a label names a host other than the link's own.
fn names_another_host(label: &str, own: &str) -> bool {
    label
        .split(|ch: char| ch.is_whitespace() || "<>\"'()[],;|".contains(ch))
        .filter(|word| word.trim_matches('.').contains('.'))
        .filter_map(|word| {
            let name = word.rsplit_once('@').map_or(word, |(_, domain)| domain);
            parsed(if is_web(word) { word } else { name })
        })
        .any(|url| url.host_str() != Some(own))
}

fn describe(found: &Found<'_>, place: Place) -> (Option<String>, Link) {
    let url = parsed(found.address);
    let own = url.as_ref().and_then(Url::host_str).map(str::to_owned);
    let mut badges = Vec::new();
    if let Some(url) = &url {
        if starts_with(found.address, "http:") {
            badges.push(Badge::warning("Not encrypted"));
        }
        if !url.username().is_empty() || url.password().is_some() {
            badges.push(Badge::warning("The text before @ isn't the host"));
        }
        if let Some(port) = url.port() {
            badges.push(Badge::warning(format!("Port {port}")));
        }
    }
    if let (Some(label), Some(own)) = (found.label, &own)
        && names_another_host(label, own)
    {
        badges.push(Badge::warning("Labelled as another address"));
    }
    let link = Link {
        address: Text::line(found.address),
        label: found.label.map(Text::line),
        place,
        badges,
    };
    (own, link)
}

/// The links of both parts of the message, grouped by host in order of appearance.
pub fn links(snapshot: &SendSnapshotV1) -> Result<Vec<LinkGroup>, Refusal> {
    let mut groups: Vec<LinkGroup> = Vec::new();
    let mut known: HashMap<Option<String>, usize> = HashMap::new();
    for (part, place) in [
        (&snapshot.body().text, Place::Message),
        (&snapshot.body().footer, Place::Footer),
    ] {
        let visible: String = part.chars().filter(|ch| !ignored(*ch)).collect();
        let live = place == Place::Message && live_markup(snapshot);
        for found in find(&visible, snapshot.chat().is_some(), live) {
            let (own, link) = describe(&found, place);
            let index = match known.get(&own) {
                Some(index) => *index,
                None if groups.len() == MAX_HOSTS => return Err(Refusal::TooManyLinks),
                None => {
                    groups.push(LinkGroup {
                        host: own.as_deref().map(host),
                        links: Vec::new(),
                        more: 0,
                    });
                    known.insert(own, groups.len() - 1);
                    groups.len() - 1
                }
            };
            let group = &mut groups[index];
            if group.links.contains(&link) {
                continue;
            }
            if group.links.len() < MAX_LINKS_PER_HOST {
                group.links.push(link);
            } else {
                group.more += 1;
            }
        }
    }
    Ok(groups)
}
