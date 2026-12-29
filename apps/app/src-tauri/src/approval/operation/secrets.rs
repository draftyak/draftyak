//! The layouts of the kinds that take a secret from the owner. What was entered is never part of
//! the record, so nothing here can show it.

use url::Url;

use super::{fact, marks, noted, number, record::Record};
use crate::approval::{
    panel::{Block, Fact, Tone},
    render::people,
};

fn interface(profile: &str) -> Option<&'static str> {
    Some(match profile {
        "messages-api-v1" => "Messages API",
        "responses-api-v1" => "Responses API",
        "chat-completions-v1" => "Chat Completions API",
        _ => return None,
    })
}

/// The whole address, and what a person can't see in its host.
fn address(endpoint: &str) -> Option<Vec<Fact>> {
    let url = Url::parse(endpoint).ok()?;
    let host = people::host(url.host_str()?);
    let mut facts = vec![Fact {
        note: marks(&host.badges),
        ..fact("Address that gets the key", endpoint)
    }];
    facts.extend(host.decoded.map(|value| Fact {
        label: "Its host as it displays",
        value,
        note: None,
    }));
    Some(facts)
}

pub(super) fn provider_key(subject: &Record) -> Option<Vec<Block>> {
    let so_far = match subject.text("intent") {
        "set" => "None",
        "replace" => "There is one. The new key takes its place.",
        _ => return None,
    };
    let profile = subject.text("profile");
    let mut facts = vec![noted(
        "Provider",
        subject.text("providerName"),
        "The name in DraftYak's settings. It proves nothing.",
    )];
    facts.extend(address(subject.text("endpoint"))?);
    facts.extend([
        fact("Key so far", so_far),
        noted("Interface", interface(profile)?, profile),
        fact("Plugin", subject.text("pluginId")),
        number("Version of its settings", &subject["configurationRevision"]),
        fact("Provider ID", subject.text("instanceId")),
        number("Record version", &subject["v"]),
    ]);
    Some(vec![
        Block::Text {
            text: "Your hub stores this key, encrypted, and uses it for the provider below.".into(),
        },
        Block::Facts { facts },
        Block::Notice {
            tone: Tone::Warning,
            text: "The hub sends the key to this address and to others of the same host, and to \
                   nothing else. Whoever runs that host can use the key."
                .into(),
        },
    ])
}

pub(super) fn pin_change(subject: &Record) -> Option<Vec<Block>> {
    if subject["scope"] != "pin" {
        return None;
    }
    Some(vec![
        Block::Text {
            text: "The new PIN takes the place of the one that you approve messages with now. The \
                   hub keeps only a hash of it, so nobody can tell you the PIN later."
                .into(),
        },
        Block::Facts {
            facts: vec![
                number("Version of the PIN so far", &subject["pinVersion"]),
                fact("Owner ID", subject.text("ownerUserId")),
            ],
        },
    ])
}

#[cfg(test)]
pub(crate) mod tests;
