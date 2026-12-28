//! The question before an address leaves the app, and the answer that its caller gets.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use tokio::sync::oneshot;

use super::{AddressError, Destination, host::Warning};
use crate::approval::{
    panel::{Block, Button, Fact, Form, Next, Panel, Press, Style, Tone, Work},
    render::text::Text,
};

const CANCEL: &str = "cancel";
const OPEN: &str = "open";

/// What became of an address.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    /// The system took it.
    Opened,
    Declined,
    /// Why it couldn't be asked or opened.
    Unavailable(&'static str),
}

impl Outcome {
    /// Another question waits for its answer.
    pub const BUSY: Self = Self::Unavailable("EXTERNAL_QUESTION_OPEN");
    pub const NO_WINDOW: Self = Self::Unavailable("EXTERNAL_WINDOW_UNAVAILABLE");
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpenError {
    NoBrowser,
    /// The owner called it off in a window of the system.
    Cancelled,
    /// This system takes no address of that length.
    TooLong,
    Failed,
}

impl OpenError {
    fn outcome(self) -> Outcome {
        match self {
            Self::NoBrowser => Outcome::Unavailable("EXTERNAL_BROWSER_MISSING"),
            Self::Cancelled => Outcome::Declined,
            Self::TooLong => Outcome::Unavailable(AddressError::TooLong.code()),
            Self::Failed => Outcome::Unavailable("EXTERNAL_OPEN_FAILED"),
        }
    }

    fn text(self) -> &'static str {
        match self {
            Self::NoBrowser => {
                "This computer names no program for web pages. Install a browser or choose one in \
                 the system's settings, then try again."
            }
            Self::TooLong => {
                "This address is too long for DraftYak to hand it to a browser on this computer."
            }
            Self::Cancelled | Self::Failed => "The system didn't open this address.",
        }
    }
}

/// Hands one address to the system. It may block.
pub(crate) type Browser = Arc<dyn Fn(&str) -> Result<(), OpenError> + Send + Sync>;

struct Turn<'a>(&'a AtomicBool);

impl<'a> Turn<'a> {
    fn take(busy: &'a AtomicBool) -> Option<Self> {
        (!busy.swap(true, Ordering::AcqRel)).then(|| Self(busy))
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// Asks one question at a time. A second one gets its answer at once and disturbs nothing.
pub(crate) async fn ask<E, Showing: Future<Output = Result<(), E>>>(
    busy: &AtomicBool,
    destination: Destination,
    browser: Browser,
    show: impl FnOnce(Box<dyn Panel>) -> Showing,
) -> Outcome {
    let Some(_turn) = Turn::take(busy) else {
        return Outcome::BUSY;
    };
    let (answer, answered) = oneshot::channel();
    let question = Question {
        destination,
        browser,
        reply: Some(Reply {
            answer: Some(answer),
            otherwise: Outcome::Declined,
        }),
        failure: None,
    };
    if show(Box::new(question)).await.is_err() {
        return Outcome::NO_WINDOW;
    }
    answered.await.unwrap_or(Outcome::Declined)
}

/// The caller's answer. Whatever ends the question, the caller hears `otherwise` at the latest when
/// this is dropped.
struct Reply {
    answer: Option<oneshot::Sender<Outcome>>,
    otherwise: Outcome,
}

impl Reply {
    fn give(mut self, outcome: Outcome) {
        self.otherwise = outcome;
    }

    fn is_awaited(&self) -> bool {
        self.answer
            .as_ref()
            .is_some_and(|answer| !answer.is_closed())
    }
}

impl Drop for Reply {
    fn drop(&mut self) {
        if let Some(answer) = self.answer.take() {
            let _ = answer.send(self.otherwise);
        }
    }
}

struct Question {
    destination: Destination,
    browser: Browser,
    reply: Option<Reply>,
    failure: Option<OpenError>,
}

impl Question {
    async fn open(&mut self) -> Next {
        let Some(mut reply) = self.reply.take().filter(Reply::is_awaited) else {
            return Next::Close;
        };
        let browser = self.browser.clone();
        let destination = self.destination.clone();
        // This goes on when the window closes, so the caller hears what really happened.
        let opening = tokio::task::spawn_blocking(move || {
            reply.otherwise = OpenError::Failed.outcome();
            match browser(destination.address()) {
                Ok(()) => reply.give(Outcome::Opened),
                Err(OpenError::Cancelled) => reply.give(Outcome::Declined),
                Err(failure) => {
                    reply.otherwise = failure.outcome();
                    return Some((reply, failure));
                }
            }
            None
        });
        match opening.await {
            Ok(Some((reply, failure))) => {
                self.reply = Some(reply);
                self.failure = Some(failure);
                Next::Again
            }
            _ => Next::Close,
        }
    }
}

fn line(label: &'static str, value: &str) -> Fact {
    Fact {
        label,
        value: Text::line(value),
        note: None,
    }
}

impl Panel for Question {
    fn form(&self) -> Form {
        let site = self.destination.site();
        let port = site.warnings.iter().find_map(|warning| match warning {
            Warning::Port(port) => Some(*port),
            _ => None,
        });
        let host = port.map_or_else(
            || site.ascii.clone(),
            |port| format!("{}:{port}", site.ascii),
        );
        let mut facts = vec![line("Site", &host)];
        facts.extend(
            site.own_letters
                .as_deref()
                .map(|name| line("In its own letters", name)),
        );
        let mut blocks = Vec::new();
        blocks.extend(self.destination.purpose().map(|purpose| Block::Text {
            text: purpose.reason().into(),
        }));
        blocks.push(Block::Facts { facts });
        // The address can be long, so nothing that matters comes after it.
        blocks.extend(site.warnings.iter().map(|warning| Block::Notice {
            tone: Tone::Warning,
            text: warning.text(),
        }));
        if self.failure.is_some() {
            blocks.push(Block::Text {
                text: "To open it yourself, copy the full address into a browser.".into(),
            });
        }
        blocks.push(Block::Facts {
            facts: vec![line("Full address", self.destination.address())],
        });
        // Another try would end the same way.
        let too_long = self.failure == Some(OpenError::TooLong);
        let mut buttons = vec![Button {
            action: CANCEL,
            label: if too_long { "Close" } else { "Cancel" },
            style: Style::Plain,
            enabled: true,
        }];
        if !too_long {
            buttons.push(Button {
                action: OPEN,
                label: if self.failure.is_some() {
                    "Try again"
                } else {
                    "Open in browser"
                },
                style: Style::Main,
                enabled: true,
            });
        }
        Form {
            title: if self.destination.purpose().is_some() {
                "Continue in your browser?"
            } else {
                "Open this address in your browser?"
            },
            blocks,
            problem: self.failure.map(|failure| failure.text().into()),
            buttons,
            // So that the question goes away with its caller.
            waiting: true,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            match press.action.as_str() {
                CANCEL => {
                    self.reply = None;
                    Next::Close
                }
                OPEN => self.open().await,
                _ => Next::Again,
            }
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        let awaited = self.reply.as_ref().is_some_and(Reply::is_awaited);
        (!awaited).then_some(Next::Close)
    }

    fn closed(&mut self) {
        self.reply = None;
    }
}

#[cfg(test)]
mod tests;
