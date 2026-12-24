//! The view of one checked item: every part of the operation the approval binds, in words, with
//! untrusted text kept apart from the window's own. The window receives this and nothing else.

use draftyak_protocol::{
    flags::{FlagCode, Severity},
    snapshot::{AuthorKind, ChatChannelType, SendSnapshotV1},
};
use serde::Serialize;

pub mod changes;
pub mod links;
pub mod page;
pub mod people;
pub mod text;

use changes::{Changes, author_label};
use links::{LinkGroup, links};
use people::{Badge, Person, person};
use text::Text;

use super::{
    snapshot::{Refusal, Review, ReviewFlag},
    time::{Clock, Notice, Obstacle, Row, Timing, obstacle},
};

/// The hub's own limit on the flags of one revision.
pub const MAX_FLAGS: usize = 1000;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Recipients {
    pub label: &'static str,
    pub people: Vec<Person>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Channel {
    pub name: Text,
    pub badges: Vec<Badge>,
    pub rows: Vec<Row>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub text: Text,
    /// Sent on a new line after the text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub footer: Option<Text>,
    pub size: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<&'static str>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagView {
    pub code: &'static str,
    pub label: &'static str,
    pub severity: Severity,
    pub severity_label: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Text>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct File {
    pub name: Text,
    pub badges: Vec<Badge>,
    pub rows: Vec<Row>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub title: &'static str,
    /// The first eight characters of the content hash, to compare with the main window's.
    pub fingerprint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test_hub: Option<&'static str>,
    pub account: Vec<Row>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<Person>,
    pub recipients: Vec<Recipients>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel: Option<Channel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<Text>,
    pub message: Message,
    pub flags: Vec<FlagView>,
    pub links: Vec<LinkGroup>,
    pub files: Vec<File>,
    pub changes: Changes,
    pub details: Vec<Row>,
}

pub fn flag_label(code: FlagCode) -> &'static str {
    match code {
        FlagCode::NewRecipient => "New recipient",
        FlagCode::RecipientAddedByAgent => "Recipient added by automation",
        FlagCode::ReplyToRedirect => "Reply-To redirects the reply",
        FlagCode::AgentAuthored => "Draft created by automation",
        FlagCode::DmarcFail => "DMARC check failed",
        FlagCode::ExternalLink => "External link",
        FlagCode::AgentInsertedContact => "Contact added by automation",
        FlagCode::AttachmentAddedByAgent => "Attachment added by automation",
        FlagCode::InvisibleChars => "Invisible characters",
        FlagCode::MassMention => "Mass mention",
        FlagCode::CrossThreadData => "Data from another conversation",
        FlagCode::SecretPattern => "Potential secret",
        FlagCode::SuspectedInstructions => "Suspected instructions",
        FlagCode::ToolDataInBody => "Tool data in draft",
        FlagCode::ToolContextUsed => "Tool context used",
        FlagCode::ToolInstructions => "Instructions in tool data",
    }
}

/// Flags to acknowledge first, then advisories, then information.
fn flags(flags: &[ReviewFlag]) -> Vec<FlagView> {
    let mut views: Vec<_> = flags
        .iter()
        .map(|flag| FlagView {
            code: flag.code.as_str(),
            label: flag_label(flag.code),
            severity: flag.severity,
            severity_label: match flag.severity {
                Severity::Ack => "Acknowledgement required",
                Severity::Info => "Information",
                Severity::Advisory => "Advisory warning",
            },
            detail: flag.detail.as_deref().map(Text::line),
        })
        .collect();
    views.sort_by_key(|view| match view.severity {
        Severity::Ack => 0,
        Severity::Advisory => 1,
        Severity::Info => 2,
    });
    views
}

/// `1234567` as `1,234,567`.
fn grouped(number: u64) -> String {
    let digits = number.to_string();
    let mut grouped = String::with_capacity(digits.len() + digits.len() / 3);
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    grouped
}

fn counted(number: usize, unit: &str) -> String {
    let plural = if number == 1 { "" } else { "s" };
    format!("{} {unit}{plural}", grouped(number as u64))
}

/// Whether markup in the message text acts in chat. The hub sends the text as typed only when
/// nobody but the owner wrote it, and otherwise escapes it. It always escapes the footer.
fn live_markup(snapshot: &SendSnapshotV1) -> bool {
    snapshot.chat().is_some()
        && snapshot
            .source()
            .authors
            .iter()
            .all(|author| matches!(author.kind, AuthorKind::Owner))
}

fn message(snapshot: &SendSnapshotV1) -> Message {
    let body = snapshot.body();
    Message {
        text: Text::body(&body.text),
        footer: (!body.footer.is_empty()).then(|| Text::body(&body.footer)),
        size: format!(
            "{}, {}",
            counted(body.text.lines().count(), "line"),
            counted(body.text.chars().count(), "character")
        ),
        note: (live_markup(snapshot) && body.text.contains('<')).then_some(
            "Slack turns text in angle brackets into links, mentions and channel names.",
        ),
    }
}

fn channel(snapshot: &SendSnapshotV1) -> Option<Channel> {
    let chat = snapshot.chat()?;
    let mut badges = Vec::new();
    if chat.external {
        badges.push(Badge::warning("People outside your organization"));
    }
    if chat.shared == Some(true) {
        badges.push(Badge::warning("Shared with another workspace"));
    }
    if chat.broadcast {
        badges.push(Badge::warning("Also posted to the whole channel"));
    }
    let mut rows = vec![
        Row::new(
            "Type",
            match chat.channel_type {
                ChatChannelType::Dm => "Direct message",
                ChatChannelType::GroupDm => "Group message",
                ChatChannelType::Public => "Public channel",
                ChatChannelType::Private => "Private channel",
            },
            None,
        ),
        Row::new("Members", grouped(chat.member_count), None),
        Row::new("Channel ID", &chat.channel_id, None),
    ];
    if let Some(thread) = &chat.thread_ts {
        rows.push(Row::new("Reply in thread", thread, None));
    }
    Some(Channel {
        name: Text::line(&chat.channel_name),
        badges,
        rows,
    })
}

fn files(review: &Review) -> Vec<File> {
    review
        .snapshot()
        .attachments()
        .iter()
        .map(|file| File {
            name: Text::line(&file.filename),
            badges: review
                .flags()
                .iter()
                .filter(|flag| {
                    flag.code == FlagCode::AttachmentAddedByAgent
                        && flag.detail.as_deref() == Some(&file.filename)
                })
                .take(1)
                .map(|flag| Badge::warning(flag_label(flag.code)))
                .collect(),
            rows: vec![
                Row::new("Type", &file.content_type, None),
                Row::new("Size", format!("{} bytes", grouped(file.size)), None),
                Row::new("SHA-256", &file.sha256, None),
            ],
        })
        .collect()
}

fn details(review: &Review) -> Vec<Row> {
    let snapshot = review.snapshot();
    let source = snapshot.source();
    let mut rows = vec![
        Row::new("Content hash", review.content_hash(), None),
        Row::new("Flags hash", review.flags_hash(), None),
        Row::new("Message ID", snapshot.outbox(), None),
        Row::new(
            "Draft ID",
            &source.draft,
            Some(format!("Version {}", source.rev)),
        ),
    ];
    rows.extend(source.authors.iter().map(|author| {
        Row::new(
            "Written by",
            author_label(&author.kind),
            Some(author.id.clone()),
        )
    }));
    if let Some(conversation) = snapshot.conversation() {
        rows.push(Row::new("Conversation ID", conversation, None));
    }
    if let Some(email) = snapshot.email() {
        for (label, value) in [
            ("Thread ID", &email.thread_id),
            ("In reply to", &email.in_reply_to),
        ] {
            rows.extend(value.as_ref().map(|value| Row::new(label, value, None)));
        }
        rows.extend(
            email
                .references
                .iter()
                .map(|reference| Row::new("References", reference, None)),
        );
    }
    rows.push(Row::new("Hub", snapshot.hub(), None));
    rows
}

impl View {
    /// `clock` only gives the zone in which earlier versions' times are written.
    pub fn new(review: &Review, clock: &Clock) -> Result<Self, Refusal> {
        if review.flags().len() > MAX_FLAGS {
            return Err(Refusal::TooManyFlags);
        }
        let snapshot = review.snapshot();
        let email = snapshot.email();
        let mut account = vec![Row::new("Account ID", snapshot.account(), None)];
        if review.required_users() > 1 {
            account.push(Row::new(
                "People who must approve",
                review.required_users().to_string(),
                None,
            ));
        }
        let view = Self {
            title: match (email, snapshot.conversation()) {
                (None, _) => "Review chat message",
                (Some(_), None) => "Review new email",
                (Some(_), Some(_)) => "Review email reply",
            },
            fingerprint: review.content_hash()[..8].to_ascii_uppercase(),
            test_hub: review.test_upstreams().then_some(
                "This is a test hub. It sends to test servers, not to real mail or chat services.",
            ),
            account,
            from: email.map(|email| person(&email.from, &[])),
            recipients: email.map_or_else(Vec::new, |email| {
                [
                    ("To", &email.to),
                    ("Cc", &email.cc),
                    ("Bcc, hidden from the others", &email.bcc),
                ]
                .into_iter()
                .filter(|(_, addresses)| !addresses.is_empty())
                .map(|(label, addresses)| Recipients {
                    label,
                    people: addresses
                        .iter()
                        .map(|address| person(address, review.flags()))
                        .collect(),
                })
                .collect()
            }),
            channel: channel(snapshot),
            subject: email.map(|email| Text::line(&email.subject)),
            message: message(snapshot),
            flags: flags(review.flags()),
            links: links(snapshot)?,
            files: files(review),
            changes: Changes::new(review.history(), clock),
            details: details(review),
        };
        if view.spells(snapshot) {
            Ok(view)
        } else {
            Err(Refusal::RenderMismatch)
        }
    }

    /// Whether the view still spells every part of what would be sent.
    fn spells(&self, snapshot: &SendSnapshotV1) -> bool {
        let body = snapshot.body();
        let message = self.message.text.source() == body.text
            && self
                .message
                .footer
                .as_ref()
                .map(Text::source)
                .unwrap_or_default()
                == body.footer;
        let files = self.files.len() == snapshot.attachments().len()
            && self
                .files
                .iter()
                .zip(snapshot.attachments())
                .all(|(shown, file)| {
                    shown.name.source() == file.filename
                        && shown.rows.iter().any(|row| row.value == file.sha256)
                });
        let addressed = match (snapshot.email(), snapshot.chat()) {
            (Some(email), None) => {
                let shown = self
                    .recipients
                    .iter()
                    .flat_map(|group| group.people.iter().map(|person| person.address.source()));
                shown.eq(email.to.iter().chain(&email.cc).chain(&email.bcc).cloned())
                    && self.subject.as_ref().map(Text::source).as_ref() == Some(&email.subject)
                    && self
                        .from
                        .as_ref()
                        .map(|from| from.address.source())
                        .as_ref()
                        == Some(&email.from)
            }
            (None, Some(chat)) => self.channel.as_ref().is_some_and(|channel| {
                channel.name.source() == chat.channel_name
                    && channel.rows.iter().any(|row| row.value == chat.channel_id)
            }),
            _ => false,
        };
        message && files && addressed
    }
}

fn state_label(review: &Review) -> &'static str {
    match review.state() {
        "PENDING_APPROVAL" => "Waiting for your approval",
        "APPROVED" => "Already approved",
        "SCHEDULED" => "Already approved and scheduled",
        "SENDING" => "Being sent",
        "RETRY_WAIT" => "Waiting to try again",
        "UNKNOWN" => "Send outcome unknown",
        "SENT" => "Already sent",
        "FAILED" => "Failed",
        "NEEDS_REAPPROVAL" => "Needs a new approval request",
        "CANCELLED" => "Cancelled",
        "REJECTED" => "Rejected",
        "SUPERSEDED" => "Replaced by a newer version",
        "EXPIRED" => "Expired",
        _ => "Not open for approval",
    }
}

fn reason_label(reason: &str) -> &'static str {
    match reason {
        "missed" => "the send time was missed",
        "new_reply" => "a new reply arrived",
        "channel_changed" => "the channel changed",
        "approver_revoked" => "an approver was removed",
        "credential_lost" => "the account must be connected again",
        "plugin_quarantined" => "a plugin was quarantined",
        "policy" => "the policy changed",
        "restored" => "the hub was restored from a backup",
        "not_found" => "the original message wasn't found",
        _ => "the hub gave no known reason",
    }
}

/// Whether the item can be approved now, in one sentence.
pub fn status(review: &Review, clock: &Clock) -> Notice {
    match obstacle(review, clock.now()) {
        None => Notice::info(state_label(review)),
        Some(Obstacle::NotPending) => Notice::warning(match review.state_reason() {
            Some(reason) => format!("{}: {}.", state_label(review), reason_label(reason)),
            None => format!("{}.", state_label(review)),
        }),
        Some(Obstacle::RequestEnded) => {
            Notice::warning("This request for approval has ended. Submit the message again.")
        }
        Some(Obstacle::SendTimePassed) => {
            Notice::warning("The send time has passed. Set a new time before you approve it.")
        }
        Some(Obstacle::SendTimeTooFar) => {
            Notice::warning("The send time is more than 30 days away. Set an earlier time.")
        }
        Some(Obstacle::LocalTimeMismatch) => {
            Notice::warning("The send time and the time written in the message don't match.")
        }
    }
}

/// The part of the view that changes with the clock.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Moment {
    pub status: Notice,
    #[serde(flatten)]
    pub timing: Timing,
}

impl Moment {
    pub fn new(review: &Review, clock: &Clock) -> Self {
        Self {
            status: status(review, clock),
            timing: Timing::new(review, clock),
        }
    }
}

#[cfg(test)]
mod tests;
