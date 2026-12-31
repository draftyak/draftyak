//! What an AI provider gets of one account: that it may have the content, and that it also drafts
//! without being asked. A record names the version of the explanation that belongs to it, and this
//! window has only the first one.

use super::{PROVIDER_NAME, fact, holder, marks, moment, noted, number, record::Record};
use crate::approval::{
    panel::{Block, Fact, Tone},
    render::{people, text::Text},
    time::Clock,
};

const EXPLANATION: u64 = 1;

/// What the hub puts into a request for a draft.
fn sent(channel: &str) -> Option<Block> {
    let text = match channel {
        "email" => {
            "For each draft the provider gets the messages of that conversation with their \
             subjects and senders, and your instruction, style notes and signature. Attachments \
             aren't sent to it."
        }
        "chat" => {
            "For each draft the provider gets the messages of that thread with their channel, \
             authors and times, and your instruction, style notes and signature. Files aren't sent \
             to it."
        }
        _ => return None,
    };
    Some(Block::Text { text: text.into() })
}

fn place(destination: &str) -> Option<&'static str> {
    Some(match destination {
        "local" => "The hub's own computer",
        "local-network" => "A computer in your own network",
        "cloud-no-train" => "The provider's own address on the internet",
        "cloud" => "An address on the internet that DraftYak doesn't know",
        "cloud-consumer-plan" => "The provider's address on the internet, with your own plan there",
        _ => return None,
    })
}

/// The host in the contract's one form of a full address.
fn host(endpoint: &str) -> Option<&str> {
    let (_, rest) = endpoint.split_once("://")?;
    let authority = rest.split('/').next()?;
    Some(match authority.rsplit_once(':') {
        Some((host, port)) if port.bytes().all(|byte| byte.is_ascii_digit()) => host,
        _ => authority,
    })
}

fn provider(subject: &Record) -> Option<Vec<Fact>> {
    let endpoint = subject.text("endpoint");
    let host = people::host(host(endpoint)?);
    let mut facts = vec![
        noted("AI provider", subject.text("providerName"), PROVIDER_NAME),
        Fact {
            note: marks(&host.badges),
            ..fact("Sent to", endpoint)
        },
    ];
    facts.extend(host.decoded.map(|value| Fact {
        label: "Its name as it displays",
        value,
        note: None,
    }));
    facts.extend([
        fact("Where that is", place(subject.text("destination"))?),
        fact("Technical interface", subject.text("profile")),
    ]);
    Some(facts)
}

fn account(subject: &Record, clock: &Clock) -> Option<Vec<Fact>> {
    if subject["disclosureVersion"] != EXPLANATION {
        return None;
    }
    let mut facts = holder(subject)?;
    facts.extend([
        moment("Connected since", &subject["createdAt"], clock),
        fact("Account ID", subject.text("account")),
        fact("Provider ID", subject.text("instance")),
        number("Version of this explanation", &subject["disclosureVersion"]),
    ]);
    Some(facts)
}

fn notice(tone: Tone, text: &str) -> Block {
    Block::Notice {
        tone,
        text: text.into(),
    }
}

/// One statement of the owner that the signature stands for.
fn statement(name: &str, provider: &str) -> Option<Block> {
    let (name, label, detail) = match name {
        "training-off" => (
            "training-off",
            "I checked that training on this content is turned off at this provider",
            None,
        ),
        "provider-named" => (
            "provider-named",
            "The messages of this workspace may go to this provider",
            Some(Text::line(provider)),
        ),
        _ => return None,
    };
    Some(Block::Check {
        name,
        label: label.into(),
        detail,
        required: true,
        on: false,
    })
}

pub(super) fn allow_provider(subject: &Record, clock: &Clock) -> Option<Vec<Block>> {
    if subject["training"] != "no-train" {
        return None;
    }
    let mut facts = provider(subject)?;
    facts.push(noted(
        "Training on your content",
        "None, as you said",
        "DraftYak can't check this.",
    ));
    facts.extend(account(subject, clock)?);
    let mut blocks = vec![
        Block::Text {
            text: "DraftYak may ask this AI provider for drafts for this account from now on. The \
                   provider can read what it gets."
                .into(),
        },
        sent(subject.text("channel"))?,
        Block::Facts { facts },
    ];
    if subject["destination"] == "local-network" && subject.text("endpoint").starts_with("http:") {
        blocks.push(notice(
            Tone::Warning,
            "The way to this provider isn't encrypted. Others in that network could read what is \
             sent.",
        ));
    }
    blocks.push(notice(
        Tone::Warning,
        "What the provider got can't be taken back. You can stop this at any time, and then it \
         gets nothing more.",
    ));
    for name in subject.list("acknowledgements") {
        blocks.push(statement(name.as_str()?, subject.text("providerName"))?);
    }
    Some(blocks)
}

pub(super) fn automatic_drafts(subject: &Record, clock: &Clock) -> Option<Vec<Block>> {
    let mut facts = provider(subject)?;
    facts.extend(account(subject, clock)?);
    let (tone, end) = if subject["destination"] == "local" {
        (
            Tone::Info,
            "The content goes only to a program on the hub's own computer. DraftYak can't check what \
             that program does with it. You can turn this off at any time.",
        )
    } else {
        (
            Tone::Warning,
            "What the provider got can't be taken back. You can turn this off at any time, and \
             then nothing more goes there by itself.",
        )
    };
    Some(vec![
        Block::Text {
            text: "DraftYak writes a draft for what is new in this account, without you asking \
                   each time, and the content goes to this provider by itself. If another provider \
                   did this for the account so far, this one takes its place. No draft is sent \
                   without your approval."
                .into(),
        },
        sent(subject.text("channel"))?,
        Block::Facts { facts },
        notice(tone, end),
    ])
}
