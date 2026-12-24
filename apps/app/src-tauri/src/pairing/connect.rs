//! The pairing's own steps in the approval window. What the hub calls itself is shown only for the
//! owner's consent, marked as unproven, and never beside the numbers to compare.

use std::future::ready;

use draftyak_desktop_pairing::AttemptId;
use draftyak_transport::RefusalCode;

use super::{Connector, Heard, Look, Problem, View};
use crate::{
    approval::{
        panel::{Block, Button, Fact, Form, Next, Panel, Press, Style, Tone, Work},
        render::text::Text,
    },
    trust::TrustError,
};

const CODE: &str = "code";
/// A code or its whole link, with a little room for spaces around it.
const LONGEST_ENTRY: usize = 1050;
const LINK_START: &str = "draftyak://pair#";

const AGAIN: &str = "again";
const ANOTHER: &str = "another";
const CANCEL: &str = "cancel";
const CLOSE: &str = "close";
const CONNECT: &str = "connect";
const CONTINUE: &str = "continue";
const DIFFER: &str = "differ";
const MATCH: &str = "match";
const STOP: &str = "stop";

/// Shows one moment of the pairing. A press counts for what this shows, not for what came since.
pub struct Connect {
    connector: Connector,
    ticket: u64,
    look: Look,
}

fn button(action: &'static str, label: &'static str, style: Style) -> Button {
    Button {
        action,
        label,
        style,
        enabled: true,
    }
}

fn text(text: &str) -> Block {
    Block::Text {
        text: text.to_owned(),
    }
}

fn fact(label: &'static str, value: &str) -> Fact {
    Fact {
        label,
        value: Text::line(value),
        note: None,
    }
}

fn numbers(numbers: &str) -> Block {
    let (first, second) = numbers.split_at(numbers.len() / 2);
    Block::Code {
        label: "The number on this computer",
        groups: vec![first.to_owned(), second.to_owned()],
    }
}

/// Whether trying again leads to the same answer until something else has changed first.
fn is_settled(problem: Problem) -> bool {
    matches!(
        problem,
        Problem::HubHere | Problem::Trust(TrustError::AlreadyPaired)
    )
}

fn tone(problem: Problem) -> Tone {
    match problem {
        Problem::NumbersDiffer
        | Problem::WrongHub
        | Problem::Refused(RefusalCode::CommitmentMismatch) => Tone::Danger,
        _ => Tone::Warning,
    }
}

impl Connect {
    pub(super) fn new(connector: Connector, ticket: u64) -> Self {
        let look = connector.look();
        Self {
            connector,
            ticket,
            look,
        }
    }

    fn attempt(&self) -> Option<AttemptId> {
        match &self.look.view {
            View::Consent { attempt, .. } | View::Compare { attempt, .. } => Some(*attempt),
            _ => None,
        }
    }

    fn pressed(&mut self, press: &Press) -> Next {
        let connector = &self.connector;
        match (press.action.as_str(), self.attempt()) {
            (CONTINUE, _) => {
                let typed = press.typed.get(CODE).map_or("", |code| code.trim());
                // The next form says what came of it.
                let _ = connector.offer(typed.strip_prefix(LINK_START).unwrap_or(typed));
            }
            (CONNECT, Some(attempt)) => connector.consent(attempt),
            (MATCH, Some(attempt)) => connector.numbers_match(attempt),
            (DIFFER, Some(attempt)) => connector.numbers_differ(attempt),
            (STOP, _) => connector.stop(),
            (AGAIN | ANOTHER, _) => connector.begin_again(),
            // Closing the window ends what the owner hasn't agreed to.
            _ => return Next::Close,
        }
        self.look = self.connector.look();
        Next::Again
    }
}

impl Panel for Connect {
    fn form(&self) -> Form {
        let problem = self.look.note.map(|note| note.text().to_owned());
        let (title, blocks, buttons, waiting) = match &self.look.view {
            View::Code => (
                "Connect to a hub",
                vec![
                    text(
                        "Open DraftYak on the computer that runs your hub and let it show a \
                         pairing code for a new device. Then paste the code here.",
                    ),
                    Block::Entry {
                        name: CODE,
                        label: "Pairing code",
                        hint: Some("A code works once, and only for a few minutes."),
                        max: LONGEST_ENTRY,
                    },
                ],
                vec![
                    button(CONTINUE, "Continue", Style::Main),
                    button(CANCEL, "Cancel", Style::Plain),
                ],
                false,
            ),
            View::Consent { hub, addresses, .. } => {
                let mut facts = vec![
                    Fact {
                        note: Some("The code says so. DraftYak can't check a name.".to_owned()),
                        ..fact("Name", &hub.name)
                    },
                    fact("Hub ID", &hub.hub_id),
                ];
                facts.extend(addresses.iter().map(|address| fact("Address", address)));
                (
                    "Connect to this hub?",
                    vec![
                        Block::Facts { facts },
                        text(
                            "Check that your hub's own screen shows the same hub ID. DraftYak \
                             doesn't connect before you choose Connect.",
                        ),
                    ],
                    vec![
                        button(CONNECT, "Connect", Style::Main),
                        button(ANOTHER, "Use another code", Style::Plain),
                        button(CANCEL, "Cancel", Style::Plain),
                    ],
                    true,
                )
            }
            View::Connecting => (
                "Connecting",
                vec![text(
                    "DraftYak connects to the hub. Next, both screens show a number to compare.",
                )],
                vec![button(CANCEL, "Cancel", Style::Plain)],
                true,
            ),
            View::Compare { numbers: six, .. } => (
                "Compare the numbers",
                vec![
                    numbers(six),
                    text("Look at the hub's screen. Does it show exactly the same number?"),
                ],
                vec![
                    button(MATCH, "They match", Style::Plain),
                    button(DIFFER, "They differ", Style::Plain),
                ],
                true,
            ),
            View::Waiting {
                hub_id,
                numbers: six,
                heard,
            } => {
                let mut blocks = vec![text(
                    "Now confirm this computer on the hub's screen. You can close this window: \
                     DraftYak goes on asking the hub.",
                )];
                blocks.extend(six.as_deref().map(|six| numbers(six)));
                blocks.push(Block::Facts {
                    facts: vec![fact("Hub ID", hub_id)],
                });
                let notice = match heard {
                    Heard::NotYet | Heard::Confirmed => None,
                    Heard::FewerRights => Some(
                        "The hub confirmed this computer, but not with all the rights that \
                         DraftYak needs here. Give it the rights of a computer on the hub.",
                    ),
                    Heard::Failed(problem) => Some(problem.text()),
                };
                blocks.extend(notice.map(|notice| Block::Notice {
                    tone: Tone::Warning,
                    text: notice.to_owned(),
                }));
                (
                    "Waiting for the hub",
                    blocks,
                    vec![
                        button(CLOSE, "Close", Style::Plain),
                        button(STOP, "Stop pairing", Style::Danger),
                    ],
                    true,
                )
            }
            View::Paired { hub_id } => (
                "Connected",
                vec![
                    text("The hub has confirmed this computer."),
                    Block::Facts {
                        facts: vec![fact("Hub ID", hub_id)],
                    },
                ],
                vec![button(CLOSE, "Done", Style::Main)],
                false,
            ),
            View::Ended(problem) => {
                let mut buttons = vec![button(CLOSE, "Close", Style::Plain)];
                if !is_settled(*problem) {
                    buttons.insert(0, button(AGAIN, "Try again", Style::Main));
                }
                (
                    "Not connected",
                    vec![
                        Block::Notice {
                            tone: tone(*problem),
                            text: problem.text().to_owned(),
                        },
                        Block::Facts {
                            facts: vec![fact("Reason", problem.code())],
                        },
                    ],
                    buttons,
                    false,
                )
            }
        };
        Form {
            title,
            blocks,
            problem,
            buttons,
            waiting,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        let next = self.pressed(&press);
        Box::pin(ready(next))
    }

    fn refresh(&mut self) -> Option<Next> {
        if self.connector.changes() == self.look.changes {
            return None;
        }
        self.look = self.connector.look();
        Some(Next::Again)
    }

    fn closed(&mut self) {
        self.connector.let_go(self.ticket);
    }
}
