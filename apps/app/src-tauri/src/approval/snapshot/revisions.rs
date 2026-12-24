//! A draft's saved revisions, checked against the snapshot that froze the last of them.
//!
//! The input is a strict JSON array of the `DraftRevision` entity, in order and without gaps,
//! ending at the frozen revision. It is display data: a review without it is still exact.

use draftyak_protocol::{
    flags::Flag,
    hash::jcs_sha256,
    jcs::parse_strict,
    snapshot::{Attachment, Author, AuthorKind, SendSnapshotV1, check_body_text},
};
use serde::{Deserialize, Serialize};

use super::Refusal;

pub const MAX_REVISIONS: usize = 32;
pub const MAX_REVISIONS_BYTES: usize = 4 * 1024 * 1024;

const MAX_SAFE: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DraftAttachment {
    pub blob_id: String,
    pub filename: String,
    pub content_type: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "channel", rename_all = "lowercase", deny_unknown_fields)]
pub enum Content {
    Email {
        to: Vec<String>,
        cc: Vec<String>,
        bcc: Vec<String>,
        subject: String,
        body: String,
        attachments: Vec<DraftAttachment>,
    },
    Chat {
        #[serde(rename = "threadTs")]
        thread_ts: Option<String>,
        broadcast: bool,
        body: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Revision {
    pub draft_id: String,
    pub rev: u64,
    pub author: Author,
    pub content: Content,
    pub content_sha256: String,
    pub flags: Vec<Flag>,
    pub created_at: u64,
}

/// What the approved text can be compared with.
#[derive(Clone, Debug)]
pub enum History {
    /// No earlier revision came with the review.
    Unavailable,
    /// The frozen revision is the draft's first.
    First,
    /// The frozen revision and the earlier one it is compared with: the owner's latest when
    /// someone else saved the frozen one, otherwise the one before it.
    Compared {
        before: Box<Revision>,
        after: Box<Revision>,
    },
}

impl Content {
    pub fn body(&self) -> &str {
        match self {
            Self::Email { body, .. } | Self::Chat { body, .. } => body,
        }
    }

    fn bounded(&self) -> bool {
        let short = |text: &str, max: usize| text.chars().count() <= max;
        match self {
            Self::Email {
                to,
                cc,
                bcc,
                subject,
                body,
                attachments,
            } => {
                [to, cc, bcc]
                    .iter()
                    .all(|list| list.len() <= 100 && list.iter().all(|address| short(address, 254)))
                    && short(subject, 2000)
                    && short(body, 100_000)
                    && check_body_text(body)
                    && attachments.len() <= 100
                    && attachments
                        .iter()
                        .all(|file| short(&file.filename, 256) && short(&file.content_type, 255))
            }
            Self::Chat {
                thread_ts, body, ..
            } => {
                thread_ts.as_deref().is_none_or(|ts| short(ts, 256))
                    && short(body, 40_000)
                    && check_body_text(body)
            }
        }
    }

    /// Whether the snapshot froze exactly this content.
    fn frozen_in(&self, snapshot: &SendSnapshotV1) -> bool {
        let same_file = |(saved, frozen): (&DraftAttachment, &Attachment)| {
            saved.filename == frozen.filename
                && saved.content_type == frozen.content_type
                && saved.size == frozen.size
                && saved.sha256 == frozen.sha256
        };
        let files = snapshot.attachments();
        self.body() == snapshot.body().text
            && match self {
                Self::Email {
                    to,
                    cc,
                    bcc,
                    subject,
                    attachments,
                    ..
                } => {
                    snapshot.email().is_some_and(|email| {
                        *to == email.to
                            && *cc == email.cc
                            && *bcc == email.bcc
                            && *subject == email.subject
                    }) && attachments.len() == files.len()
                        && attachments.iter().zip(files).all(same_file)
                }
                Self::Chat {
                    thread_ts,
                    broadcast,
                    ..
                } => {
                    snapshot.chat().is_some_and(|chat| {
                        *thread_ts == chat.thread_ts && *broadcast == chat.broadcast
                    }) && files.is_empty()
                }
            }
    }
}

fn is_owner(author: &Author) -> bool {
    matches!(author.kind, AuthorKind::Owner)
}

fn same_author(left: &Author, right: &Author) -> bool {
    left.id == right.id && std::mem::discriminant(&left.kind) == std::mem::discriminant(&right.kind)
}

/// The revisions' own rules: one draft, consecutive numbers, times in order, right hashes.
fn consistent(revisions: &[Revision]) -> bool {
    revisions.iter().all(|revision| {
        (1..=MAX_SAFE).contains(&revision.rev)
            && revision.created_at <= MAX_SAFE
            && revision.content.bounded()
            && jcs_sha256(&revision.content).is_ok_and(|hash| hash == revision.content_sha256)
    }) && revisions.windows(2).all(|pair| {
        pair[1].draft_id == pair[0].draft_id
            && pair[1].rev == pair[0].rev + 1
            && pair[1].created_at >= pair[0].created_at
    })
}

/// A snapshot names every author since the first revision, each once, in order of appearance.
fn authors_agree(revisions: &[Revision], snapshot: &SendSnapshotV1) -> bool {
    let named = &snapshot.source().authors;
    let mut seen: Vec<&Author> = Vec::new();
    for revision in revisions {
        if !seen
            .iter()
            .any(|author| same_author(author, &revision.author))
        {
            seen.push(&revision.author);
        }
    }
    if revisions.first().is_some_and(|first| first.rev == 1) {
        seen.len() == named.len()
            && seen
                .iter()
                .zip(named)
                .all(|(seen, named)| same_author(seen, named))
    } else {
        seen.iter()
            .all(|author| named.iter().any(|named| same_author(author, named)))
    }
}

impl History {
    pub(super) fn check(bytes: Option<&[u8]>, snapshot: &SendSnapshotV1) -> Result<Self, Refusal> {
        let Some(bytes) = bytes else {
            return Ok(Self::Unavailable);
        };
        if bytes.len() > MAX_REVISIONS_BYTES {
            return Err(Refusal::RevisionsInvalid);
        }
        let value = parse_strict(bytes).map_err(|_| Refusal::RevisionsInvalid)?;
        let mut revisions: Vec<Revision> =
            serde_json::from_value(value.clone()).map_err(|_| Refusal::RevisionsInvalid)?;
        // Serde also reads a struct from an array; only the written form counts.
        if serde_json::to_value(&revisions).ok() != Some(value)
            || revisions.is_empty()
            || revisions.len() > MAX_REVISIONS
            || !consistent(&revisions)
        {
            return Err(Refusal::RevisionsInvalid);
        }
        let agrees = authors_agree(&revisions, snapshot);
        let after = revisions.pop().ok_or(Refusal::RevisionsInvalid)?;
        if !agrees
            || after.draft_id != snapshot.source().draft
            || after.rev != snapshot.source().rev
            || !after.content.frozen_in(snapshot)
        {
            return Err(Refusal::RevisionMismatch);
        }
        let owners_latest = revisions
            .iter()
            .rposition(|revision| is_owner(&revision.author))
            .filter(|_| !is_owner(&after.author));
        let before = match owners_latest {
            Some(index) => Some(revisions.swap_remove(index)),
            None => revisions.pop(),
        };
        Ok(match before {
            Some(before) => Self::Compared {
                before: Box::new(before),
                after: Box::new(after),
            },
            None if after.rev == 1 => Self::First,
            None => Self::Unavailable,
        })
    }
}
