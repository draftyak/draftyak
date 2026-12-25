//! One mailbox in files that only the owner of a key can open.

use super::{fact, hash, holder, record::Record};
use crate::approval::panel::{Block, Tone};

pub(super) fn mailbox(subject: &Record) -> Option<Vec<Block>> {
    if subject["scope"] != "export" || subject["channel"] != "email" {
        return None;
    }
    let mut facts = holder(subject)?;
    facts.extend([
        hash("Public key", subject.text("recipient")),
        fact("Account ID", subject.text("account")),
    ]);
    Some(vec![
        Block::Text {
            text: "The hub writes what it stored from this mailbox into two encrypted files for \
                   this computer: the messages, and a list that describes every message."
                .into(),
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
            text: "Nothing changes in the mailbox or on the hub.".into(),
        },
    ])
}
