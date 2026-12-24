//! What changed between an earlier saved version of the draft and the frozen one, and who saved
//! each. The comparison is an aid: the whole message is always shown beside it.

use draftyak_protocol::snapshot::AuthorKind;
use serde::Serialize;

use super::text::{Text, hidden};
use crate::approval::{
    snapshot::revisions::{Content, DraftAttachment, History, Revision},
    time::Clock,
};

/// Comparison table cells. Past this, whole lines and then the whole text count as changed.
const MAX_CELLS: usize = 4_000_000;
/// Characters of unchanged text kept beside a change.
const CONTEXT: usize = 160;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Same,
    Removed,
    Added,
    /// Unchanged text that is counted instead of repeated.
    Skipped,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Span {
    pub kind: Kind,
    pub text: Text,
    pub characters: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct FieldChange {
    pub label: &'static str,
    pub removed: Vec<Text>,
    pub added: Vec<Text>,
}

/// `Version 2, saved by Automation`, and when.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Version {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Changes {
    Unavailable,
    First,
    Compared {
        before: Version,
        after: Version,
        fields: Vec<FieldChange>,
        body: Vec<Span>,
    },
}

pub fn author_label(kind: &AuthorKind) -> &'static str {
    match kind {
        AuthorKind::Owner => "Owner",
        AuthorKind::Ai => "Automation",
        AuthorKind::Agent => "Agent",
        AuthorKind::Plugin => "Plugin",
    }
}

fn version(revision: &Revision, clock: &Clock) -> Version {
    Version {
        title: format!(
            "Version {}, saved by {}",
            revision.rev,
            author_label(&revision.author.kind)
        ),
        saved: clock
            .here(revision.created_at)
            .map(|local| format!("{}, {}", local.date_time, local.zone)),
    }
}

/// Words, stretches of spacing, line breaks and single symbols. Text outside ASCII stays together,
/// so no letter is parted from its marks.
fn words(text: &str) -> Vec<&str> {
    #[derive(Eq, PartialEq)]
    enum Class {
        Word,
        Space,
        Single,
    }
    let class = |ch: char| {
        if hidden(ch) && ch != '\t' {
            Class::Single
        } else if ch.is_whitespace() {
            Class::Space
        } else if ch.is_alphanumeric() || !ch.is_ascii() {
            Class::Word
        } else {
            Class::Single
        }
    };
    let mut words = Vec::new();
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let kind = class(first);
        let length = match kind {
            Class::Single => first.len_utf8(),
            _ => rest.find(|ch| class(ch) != kind).unwrap_or(rest.len()),
        };
        let (word, tail) = rest.split_at(length);
        words.push(word);
        rest = tail;
    }
    words
}

fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

/// Joins neighbours of one kind, with removed text before the text that replaces it.
fn push(spans: &mut Vec<(Kind, String)>, kind: Kind, text: &str) {
    if text.is_empty() {
        return;
    }
    let last = spans.len();
    if kind == Kind::Removed && last > 0 && spans[last - 1].0 == Kind::Added {
        if last > 1 && spans[last - 2].0 == Kind::Removed {
            spans[last - 2].1.push_str(text);
        } else {
            spans.insert(last - 1, (kind, text.to_owned()));
        }
    } else if let Some((_, tail)) = spans.last_mut().filter(|(tail, _)| *tail == kind) {
        tail.push_str(text);
    } else {
        spans.push((kind, text.to_owned()));
    }
}

/// The longest common subsequence of two token lists, or `None` past the table limit.
fn aligned(before: &[&str], after: &[&str]) -> Option<Vec<(Kind, String)>> {
    let width = after.len() + 1;
    let cells = (before.len() + 1)
        .checked_mul(width)
        .filter(|cells| *cells <= MAX_CELLS)?;
    let mut table = vec![0_u32; cells];
    for (row, old) in before.iter().enumerate().rev() {
        for (column, new) in after.iter().enumerate().rev() {
            table[row * width + column] = if old == new {
                table[(row + 1) * width + column + 1] + 1
            } else {
                table[(row + 1) * width + column].max(table[row * width + column + 1])
            };
        }
    }
    let mut spans = Vec::new();
    let (mut row, mut column) = (0, 0);
    while row < before.len() && column < after.len() {
        if before[row] == after[column] {
            push(&mut spans, Kind::Same, before[row]);
            row += 1;
            column += 1;
        } else if table[(row + 1) * width + column] >= table[row * width + column + 1] {
            push(&mut spans, Kind::Removed, before[row]);
            row += 1;
        } else {
            push(&mut spans, Kind::Added, after[column]);
            column += 1;
        }
    }
    push(&mut spans, Kind::Removed, &before[row..].concat());
    push(&mut spans, Kind::Added, &after[column..].concat());
    Some(spans)
}

fn compare(before: &str, after: &str) -> Vec<(Kind, String)> {
    for tokens in [words as fn(&str) -> Vec<&str>, lines] {
        let (old, new) = (tokens(before), tokens(after));
        let start = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
        let end = old[start..]
            .iter()
            .rev()
            .zip(new[start..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        let (old_end, new_end) = (old.len() - end, new.len() - end);
        if let Some(middle) = aligned(&old[start..old_end], &new[start..new_end]) {
            let mut spans = Vec::new();
            push(&mut spans, Kind::Same, &old[..start].concat());
            for (kind, text) in &middle {
                push(&mut spans, *kind, text);
            }
            push(&mut spans, Kind::Same, &old[old_end..].concat());
            return spans;
        }
    }
    let mut spans = Vec::new();
    push(&mut spans, Kind::Removed, before);
    push(&mut spans, Kind::Added, after);
    spans
}

/// A long unchanged stretch keeps its ends, cut between words, and counts the middle.
fn shortened(text: &str, first: bool, last: bool) -> Vec<Span> {
    let same = |text: &str| Span {
        kind: Kind::Same,
        text: Text::body(text),
        characters: text.chars().count(),
    };
    let nth = |index: usize| {
        text.char_indices()
            .nth(index)
            .map_or(text.len(), |(at, _)| at)
    };
    let total = text.chars().count();
    if total <= 4 * CONTEXT {
        return vec![same(text)];
    }
    let head = if first {
        0
    } else {
        let from = nth(CONTEXT);
        from + text[from..].find(char::is_whitespace).unwrap_or(0)
    };
    let tail = if last {
        text.len()
    } else {
        let to = nth(total - CONTEXT);
        text[..to].rfind(char::is_whitespace).unwrap_or(to)
    };
    if head >= tail {
        return vec![same(text)];
    }
    let mut spans = vec![Span {
        kind: Kind::Skipped,
        text: Text::default(),
        characters: text[head..tail].chars().count(),
    }];
    if head > 0 {
        spans.insert(0, same(&text[..head]));
    }
    if tail < text.len() {
        spans.push(same(&text[tail..]));
    }
    spans
}

fn body(before: &str, after: &str) -> Vec<Span> {
    if before == after {
        return Vec::new();
    }
    let spans = compare(before, after);
    let last = spans.len() - 1;
    spans
        .iter()
        .enumerate()
        .flat_map(|(index, (kind, text))| match kind {
            Kind::Same => shortened(text, index == 0, index == last),
            _ => vec![Span {
                kind: *kind,
                text: Text::body(text),
                characters: text.chars().count(),
            }],
        })
        .collect()
}

fn field(label: &'static str, before: &[String], after: &[String]) -> Option<FieldChange> {
    if before == after {
        return None;
    }
    // Each entry answers for one: a list that loses one of two equal files has lost a file.
    let missing = |from: &[String], other: &[String]| -> Vec<Text> {
        let mut rest: Vec<&String> = other.iter().collect();
        from.iter()
            .filter(|item| match rest.iter().position(|left| left == item) {
                Some(index) => {
                    rest.swap_remove(index);
                    false
                }
                None => true,
            })
            .map(|item| Text::line(item))
            .collect()
    };
    Some(FieldChange {
        label,
        removed: missing(before, after),
        added: missing(after, before),
    })
}

fn files(attachments: &[DraftAttachment]) -> Vec<String> {
    attachments
        .iter()
        .map(|file| {
            format!(
                "{} ({}, {} bytes, SHA-256 {})",
                file.filename, file.content_type, file.size, file.sha256
            )
        })
        .collect()
}

fn fields(before: &Content, after: &Content) -> Vec<FieldChange> {
    let one = |text: &str| vec![text.to_owned()];
    let changes = match (before, after) {
        (
            Content::Email {
                to,
                cc,
                bcc,
                subject,
                attachments,
                ..
            },
            Content::Email {
                to: new_to,
                cc: new_cc,
                bcc: new_bcc,
                subject: new_subject,
                attachments: new_attachments,
                ..
            },
        ) => vec![
            field("To", to, new_to),
            field("Cc", cc, new_cc),
            field("Bcc", bcc, new_bcc),
            field("Subject", &one(subject), &one(new_subject)),
            field("Attachments", &files(attachments), &files(new_attachments)),
        ],
        (
            Content::Chat {
                thread_ts,
                broadcast,
                ..
            },
            Content::Chat {
                thread_ts: new_thread,
                broadcast: new_broadcast,
                ..
            },
        ) => {
            let thread = |ts: &Option<String>| {
                one(&ts.as_deref().map_or("New message".to_owned(), |ts| {
                    format!("Reply in thread {ts}")
                }))
            };
            let posted = |broadcast: bool| {
                one(if broadcast {
                    "Also posted to the channel"
                } else {
                    "Only in its thread"
                })
            };
            vec![
                field("Thread", &thread(thread_ts), &thread(new_thread)),
                field("Channel", &posted(*broadcast), &posted(*new_broadcast)),
            ]
        }
        _ => Vec::new(),
    };
    changes.into_iter().flatten().collect()
}

impl Changes {
    pub fn new(history: &History, clock: &Clock) -> Self {
        match history {
            History::Unavailable => Self::Unavailable,
            History::First => Self::First,
            History::Compared { before, after } => Self::Compared {
                before: version(before, clock),
                after: version(after, clock),
                fields: fields(&before.content, &after.content),
                body: body(before.content.body(), after.content.body()),
            },
        }
    }
}
