//! One account in files that only the owner of a key can open.

use super::{fact, hash, holder, record::Record};
use crate::approval::panel::{Block, Tone};

pub(super) fn account(subject: &Record) -> Option<Vec<Block>> {
    if subject["scope"] != "export" {
        return None;
    }
    let (written, unchanged) = match subject.text("channel") {
        "email" => (
            "The hub writes what it stored from this mailbox into two encrypted files for this \
             computer: the messages, and a list that describes every message.",
            "Nothing changes in the mailbox or on the hub.",
        ),
        "chat" => (
            "The hub writes every message that it stored from this account, with its text, into \
             one encrypted file for this computer.",
            "Nothing changes in the account or on the hub.",
        ),
        _ => return None,
    };
    let mut facts = holder(subject)?;
    facts.extend([
        hash("Public key", subject.text("recipient")),
        fact("Account ID", subject.text("account")),
    ]);
    Some(vec![
        Block::Text {
            text: written.into(),
        },
        Block::Facts { facts },
        Block::Notice {
            tone: Tone::Warning,
            text: "Whoever has the secret key that belongs to this public key can read all of it, \
                   and a file that was exported can't be taken back. Compare the key with your own \
                   before you go on."
                .into(),
        },
        Block::Notice {
            tone: Tone::Info,
            text: unchanged.into(),
        },
    ])
}
