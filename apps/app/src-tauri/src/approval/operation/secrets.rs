//! The layouts of the kinds that take a secret from the owner. What was entered is never part of
//! the record, so nothing here can show it.

use serde_json::Value;
use url::Url;

use super::{fact, noted, number};
use crate::approval::{
    panel::{Block, Fact, Tone},
    render::people,
};

fn text<'a>(value: &'a Value, member: &str) -> &'a str {
    value[member].as_str().unwrap_or_default()
}

fn interface(profile: &str) -> &'static str {
    match profile {
        "messages-api-v1" => "Messages API",
        "responses-api-v1" => "Responses API",
        _ => "Chat Completions API",
    }
}

/// The whole address, and what a person can't see in its host.
fn address(endpoint: &str) -> Vec<Fact> {
    let url = Url::parse(endpoint).ok();
    let host = people::host(url.as_ref().and_then(Url::host_str).unwrap_or_default());
    let marks: Vec<&str> = host
        .badges
        .iter()
        .map(|badge| badge.label.as_str())
        .collect();
    let mut facts = vec![Fact {
        note: (!marks.is_empty()).then(|| marks.join(". ")),
        ..fact("Address that gets the key", endpoint)
    }];
    facts.extend(host.decoded.map(|value| Fact {
        label: "Its host as it displays",
        value,
        note: None,
    }));
    facts
}

pub(super) fn provider_key(subject: &Value) -> Vec<Block> {
    let replaces = subject["intent"] == "replace";
    let mut facts = vec![noted(
        "Provider",
        text(subject, "providerName"),
        "The name in DraftYak's settings. It proves nothing.",
    )];
    facts.extend(address(text(subject, "endpoint")));
    facts.extend([
        fact(
            "Key so far",
            if replaces {
                "There is one. The new key takes its place."
            } else {
                "None"
            },
        ),
        noted(
            "Interface",
            interface(text(subject, "profile")),
            text(subject, "profile"),
        ),
        fact("Plugin", text(subject, "pluginId")),
        number("Version of its settings", &subject["configurationRevision"]),
        fact("Provider ID", text(subject, "instanceId")),
        number("Record version", &subject["v"]),
    ]);
    vec![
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
    ]
}

pub(super) fn pin_change(subject: &Value) -> Vec<Block> {
    vec![
        Block::Text {
            text: "The new PIN takes the place of the one that you approve messages with now. The \
                   hub keeps only a hash of it, so nobody can tell you the PIN later."
                .into(),
        },
        Block::Facts {
            facts: vec![
                number("Version of the PIN so far", &subject["pinVersion"]),
                fact("Owner ID", text(subject, "ownerUserId")),
            ],
        },
    ]
}

#[cfg(test)]
pub(crate) mod tests;
