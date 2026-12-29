//! The form of one pending operation, from its first look to its end. It ends after two minutes,
//! and then a new operation takes its place instead of more time.

use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use super::{differing::Differing, secrets, wanted::trouble};
use crate::approval::{
    admin_confirm::{self, Approver, Failure, Halt, explain},
    operation::{Asked, Kind, Operation},
    panel::{Block, Button, Form, Next, Panel, Press, Style, Tone, Work},
    secret::Secret,
    time::Clock,
};

const MATCH: &str = "match";
const DIFFER: &str = "differ";
const CONFIRM: &str = "confirm";
pub(crate) const AGAIN: &str = "again";
pub(crate) const CLOSE: &str = "close";
pub(crate) const PIN: &str = "pin";

/// Time that only moves forward, for what ends by itself, and this computer's clock, to say when.
/// Setting that clock doesn't give anything more time.
#[derive(Clone)]
pub struct Timer {
    elapsed: Arc<dyn Fn() -> Duration + Send + Sync>,
    clock: Arc<dyn Fn() -> Clock + Send + Sync>,
}

impl Timer {
    pub fn new(
        elapsed: impl Fn() -> Duration + Send + Sync + 'static,
        clock: impl Fn() -> Clock + Send + Sync + 'static,
    ) -> Self {
        Self {
            elapsed: Arc::new(elapsed),
            clock: Arc::new(clock),
        }
    }

    pub fn system() -> Self {
        let start = Instant::now();
        Self::new(move || start.elapsed(), Clock::system)
    }

    pub fn now(&self) -> Duration {
        (self.elapsed)()
    }

    /// `17:12:41`, when `end` comes. A form is drawn once and stays right with it; drawing it again
    /// every second would clear a PIN that is being typed.
    pub(crate) fn shows(&self, end: Duration) -> String {
        let clock = (self.clock)();
        let left = end.saturating_sub(self.now()).as_millis();
        let instant = clock.now() + u64::try_from(left).unwrap_or(0);
        let Some(local) = clock.here(instant) else {
            return format!("{instant} ms");
        };
        let minute = local.date_time.rsplit(' ').next().unwrap_or_default();
        let zone = if clock.zone().is_some() { "" } else { " UTC" };
        format!("{minute}:{:02}{zone}", instant / 1000 % 60)
    }
}

pub(crate) fn button(action: &'static str, label: &'static str, style: Style) -> Button {
    Button {
        action,
        label,
        style,
        enabled: true,
    }
}

pub(crate) fn notice(tone: Tone, text: impl Into<String>) -> Block {
    Block::Notice {
        tone,
        text: text.into(),
    }
}

pub(crate) fn pin_field() -> Block {
    Block::Secret {
        name: PIN,
        label: "PIN",
        hint: Some("The PIN that you approve messages with"),
        digits: true,
        max: 64,
    }
}

/// An operation as the owner sees it, until its two minutes are over.
struct Shown {
    operation: Operation,
    ends: Duration,
    /// It took the place of another one that said something else.
    changed: bool,
    /// The hub has the secret of this operation. It takes no other for it.
    held: bool,
}

impl Shown {
    async fn fetch(
        hub: &dyn Approver,
        timer: &Timer,
        differing: &Differing,
        asked: &Asked,
    ) -> Result<Self, Failure> {
        // The hub's answer is older than its arrival, so the time counts from the question.
        let asked_at = timer.now();
        let operation = admin_confirm::propose(hub, asked).await?;
        if operation
            .comparison()
            .is_some_and(|comparison| differing.holds(comparison))
        {
            return Err(Failure::refused("PAIR_DIGITS_DIFFERED"));
        }
        Ok(Self {
            ends: asked_at + operation.remaining(),
            operation,
            changed: false,
            held: false,
        })
    }
}

enum Stage {
    /// A new device only: nobody types a PIN before the digits were compared.
    Compare(Shown),
    Decide(Shown),
    Differ,
    Over {
        last: Operation,
        code: &'static str,
    },
    Unknown(&'static str),
    Accepted,
    Closed,
}

pub struct AdminPanel {
    hub: Arc<dyn Approver>,
    timer: Timer,
    differing: Differing,
    asked: Asked,
    stage: Stage,
    /// The boxes as they were at the last press, for a form that is only drawn again. The window
    /// refuses a confirmation while one of them isn't ticked.
    ticked: BTreeMap<String, bool>,
    problem: Option<String>,
    follow: Option<Box<dyn FnOnce(String) + Send>>,
}

impl AdminPanel {
    /// Makes the operation at the hub and checks it. Without a checked one there is no form.
    pub async fn open(
        hub: Arc<dyn Approver>,
        timer: Timer,
        differing: Differing,
        asked: Asked,
    ) -> Result<Self, &'static str> {
        let shown = Shown::fetch(&*hub, &timer, &differing, &asked)
            .await
            .map_err(|failure| failure.code)?;
        Ok(Self {
            stage: Self::first(shown),
            hub,
            timer,
            differing,
            asked,
            ticked: BTreeMap::new(),
            problem: None,
            follow: None,
        })
    }

    /// `follow` gets the id of the operation once the hub has taken it, or may have.
    pub fn followed_by(mut self, follow: impl FnOnce(String) + Send + 'static) -> Self {
        self.follow = Some(Box::new(follow));
        self
    }

    fn first(shown: Shown) -> Stage {
        match shown.operation.kind() {
            Kind::PairConfirm => Stage::Compare(shown),
            _ => Stage::Decide(shown),
        }
    }

    fn stands(&self, shown: &Shown) -> bool {
        self.timer.now() < shown.ends
    }

    /// Ends the operation that is shown, and keeps it only to compare a new one with it.
    fn over(&mut self, code: &'static str) {
        self.stage = match std::mem::replace(&mut self.stage, Stage::Closed) {
            Stage::Compare(shown) | Stage::Decide(shown) => Stage::Over {
                last: shown.operation,
                code,
            },
            stage => stage,
        };
    }

    /// Whether the operation that is shown has run out. It is over then, whatever was pressed.
    fn ran_out(&mut self) -> bool {
        let (Stage::Compare(shown) | Stage::Decide(shown)) = &self.stage else {
            return false;
        };
        if self.stands(shown) {
            return false;
        }
        self.over("OPERATION_ENDED");
        true
    }

    fn compared(&mut self, same: bool) {
        self.stage = match std::mem::replace(&mut self.stage, Stage::Closed) {
            Stage::Compare(shown) if same => Stage::Decide(shown),
            Stage::Compare(shown) => {
                if let Some(comparison) = shown.operation.comparison() {
                    self.differing.add(comparison);
                }
                Stage::Differ
            }
            stage => stage,
        };
    }

    async fn confirm(&mut self, mut press: Press) {
        let Stage::Decide(shown) = &mut self.stage else {
            return;
        };
        let (hub, asked, operation) = (&*self.hub, &self.asked, &shown.operation);
        let pin = Secret::take(&mut press, PIN);
        if operation.kind().takes_secret() && !shown.held {
            let secret = match secrets::entered(operation.kind(), &mut press, &pin) {
                Ok(secret) => secret,
                Err(problem) => {
                    self.problem = Some(problem);
                    return;
                }
            };
            match admin_confirm::hand_over(hub, asked, operation, &secret).await {
                Ok(()) => shown.held = true,
                Err(Halt::Standing(code)) => {
                    self.problem = Some(secrets::not_held(code));
                    return;
                }
                Err(halt) => return self.halted(halt),
            }
        }
        let id = operation.id().to_owned();
        let end = admin_confirm::confirm(hub, asked, operation, pin.reveal()).await;
        let follows = matches!(end, Ok(()) | Err(Halt::Unknown(_)));
        match end {
            Ok(()) => self.stage = Stage::Accepted,
            Err(halt) => self.halted(halt),
        }
        if follows && let Some(follow) = self.follow.take() {
            follow(id);
        }
    }

    fn halted(&mut self, halt: Halt) {
        match halt {
            Halt::Standing(code) => self.problem = Some(explain(code)),
            Halt::Over(code) => self.over(code),
            Halt::Unknown(code) => self.stage = Stage::Unknown(code),
        }
    }

    /// A new operation in place of the ended one. It is read and compared from the start.
    async fn again(&mut self) {
        let Stage::Over { last, .. } = &self.stage else {
            return;
        };
        match Shown::fetch(&*self.hub, &self.timer, &self.differing, &self.asked).await {
            Ok(shown) => {
                let changed = !last.asks_the_same_as(&shown.operation);
                self.stage = Self::first(Shown { changed, ..shown });
            }
            Err(failure) => self.problem = Some(trouble(self.asked.kind(), failure.code)),
        }
    }

    fn shown(&self, shown: &Shown, compare: bool) -> (Vec<Block>, Vec<Button>) {
        let kind = shown.operation.kind();
        let mut blocks = Vec::new();
        if shown.changed {
            blocks.push(notice(
                Tone::Warning,
                "This isn't what the last request said. Read it again.",
            ));
        }
        blocks.extend(shown.operation.blocks(&(self.timer.clock)()));
        for block in &mut blocks {
            if let Block::Check { name, on, .. } = block {
                *on = self.ticked.get(*name) == Some(&true);
            }
        }
        let cancel = button(CLOSE, "Cancel", Style::Plain);
        let buttons = if !kind.confirmable() {
            return (blocks, vec![button(CLOSE, "Close", Style::Plain)]);
        } else if compare {
            vec![
                button(MATCH, "The digits match", Style::Main),
                button(DIFFER, "They differ", Style::Danger),
                cancel,
            ]
        } else {
            blocks.extend(secrets::fields(kind, shown.held));
            vec![button(CONFIRM, kind.action(), Style::Main), cancel]
        };
        blocks.push(notice(
            Tone::Info,
            format!("This request ends at {}.", self.timer.shows(shown.ends)),
        ));
        (blocks, buttons)
    }
}

impl Panel for AdminPanel {
    fn form(&self) -> Form {
        let close = || vec![button(CLOSE, "Close", Style::Main)];
        let mut waiting = false;
        let over = |code: &'static str| {
            let reason = match code {
                "OPERATION_ENDED" => {
                    "This request ended after two minutes. Nothing was confirmed.".to_owned()
                }
                _ => explain(code),
            };
            (
                vec![notice(Tone::Warning, reason)],
                vec![
                    button(AGAIN, "Start again", Style::Main),
                    button(CLOSE, "Close", Style::Plain),
                ],
            )
        };
        let (blocks, buttons) = match &self.stage {
            Stage::Compare(shown) | Stage::Decide(shown) if self.stands(shown) => {
                waiting = true;
                self.shown(shown, matches!(self.stage, Stage::Compare(_)))
            }
            Stage::Compare(_) | Stage::Decide(_) => over("OPERATION_ENDED"),
            Stage::Over { code, .. } => over(code),
            Stage::Differ => (
                vec![notice(
                    Tone::Danger,
                    "The device was not confirmed and has no rights. Someone else may have used \
                     the code. Make a new one, and give it only to your own device.",
                )],
                close(),
            ),
            Stage::Unknown(code) => (
                vec![
                    notice(Tone::Warning, explain(code)),
                    Block::Text {
                        text: secrets::unsure(self.asked.kind()).into(),
                    },
                ],
                close(),
            ),
            Stage::Accepted => (
                vec![notice(Tone::Info, self.asked.kind().accepted())],
                close(),
            ),
            Stage::Closed => (Vec::new(), close()),
        };
        Form {
            title: self.asked.kind().title(),
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting,
        }
    }

    fn press(&mut self, mut press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            self.ticked = std::mem::take(&mut press.checks);
            if press.action == CLOSE {
                self.closed();
                return Next::Close;
            }
            self.ran_out();
            match press.action.as_str() {
                MATCH => self.compared(true),
                DIFFER => self.compared(false),
                CONFIRM => self.confirm(press).await,
                AGAIN => self.again().await,
                _ => {}
            }
            Next::Again
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        self.ran_out().then_some(Next::Again)
    }

    fn closed(&mut self) {
        self.stage = Stage::Closed;
        self.follow = None;
    }
}

#[cfg(test)]
pub(crate) mod tests;
