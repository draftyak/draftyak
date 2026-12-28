//! The panel for the PIN. The hub takes its first PIN once, from the device that it paired with at
//! its own start. After every attempt the hub is asked how this computer stands, and nothing but
//! that answer counts as done.

use std::sync::Arc;

use draftyak_protocol::statements::pair_confirm::DeviceCapability;
use draftyak_transport::device_request::{DeviceRequest, DeviceStatus, ExchangeError};
use zeroize::Zeroizing;

use super::{
    blocking,
    recovery::{Binding, RecoveryKeeper, after_pin, forget},
};
use crate::{
    approval::{
        panel::{Block, Button, Form, Next, Panel, Press, Style, Work},
        render::text::Text,
    },
    autostart::{Autostart, Shown},
    transport_adapter::{HubClient, HubError},
};

pub(super) const PIN_DIGITS: std::ops::RangeInclusive<usize> = 6..=64;
const PIN: &str = "pin";
const AGAIN: &str = "again";
const AUTOSTART: &str = "autostart";
const SET: &str = "set";
const CHECK: &str = "check";
const RESTART: &str = "restart";
const LATER: &str = "later";

pub(super) const LENGTH: &str = "The PIN needs 6 to 64 digits, and nothing but digits.";
pub(super) const MISMATCH: &str = "The two PINs differ. Type both again.";
const NOT_SET: &str = "Your hub has no PIN yet. Type it again.";
const NO_ANSWER: &str = "The hub still doesn't answer. Wait a moment, then check again.";
const NO_APPROVAL: &str = "Your hub knows this computer, but without the right to approve messages. A device that has it can change that.";
const AUTOSTART_FAILED: &str = "DraftYak couldn't change whether it starts when you sign in. You can do that later in your system's settings.";
const FIRST_TRY_COUNTS: &str = "The hub had already taken the PIN of your first try. That one counts, not the one you typed last.";
const HAD_A_PIN: &str = "This hub already had its PIN. The one you typed now changed nothing.";

/// What the panels of the first run work with.
#[derive(Clone)]
pub struct Tools {
    pub client: Arc<HubClient>,
    /// `None` while the app has nothing that starts it with the session.
    pub autostart: Option<Arc<Autostart>>,
    pub recovery: Arc<RecoveryKeeper>,
    /// Ends the hub and starts it again. The app then opens the setup by itself.
    pub restart: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Step {
    Ask,
    /// An answer got lost. Only reading how the hub stands is offered.
    Unsure,
    /// The hub has to take its recovery code first, which it does only at a start.
    NoCode,
    /// Another device set the hub's PIN.
    Owned,
}
impl From<Binding> for Step {
    fn from(binding: Binding) -> Self {
        match binding {
            Binding::Bound => Self::Ask,
            Binding::StartAgain => Self::NoCode,
            Binding::Owned => Self::Owned,
        }
    }
}

pub struct PinPanel {
    tools: Tools,
    step: Step,
    autostart: Option<Shown>,
    /// A PIN whose answer got lost may still have been taken.
    lost: bool,
    /// What the next panel has to say as well.
    notes: Vec<&'static str>,
    problem: Option<String>,
}

impl PinPanel {
    pub async fn open(tools: Tools) -> Result<Self, &'static str> {
        let (recovery, autostart) = (tools.recovery.clone(), tools.autostart.clone());
        let (binding, autostart) = blocking(move || {
            let shown = autostart.map(|autostart| {
                // The hub runs here, so an owner who never chose gets the default, which is on.
                let _ = autostart.started(true);
                autostart.shown()
            });
            Ok((recovery.binding()?, shown))
        })
        .await?;
        Ok(Self {
            tools,
            step: binding.into(),
            autostart,
            lost: false,
            notes: Vec::new(),
            problem: None,
        })
    }

    async fn set(&mut self, mut press: Press) -> Next {
        if let (Some(shown), Some(on)) = (&mut self.autostart, press.checks.get(AUTOSTART)) {
            shown.on = *on;
        }
        let pin = press.typed.remove(PIN).unwrap_or_default();
        let again = press.typed.remove(AGAIN).unwrap_or_default();
        drop(press);
        if !is_pin(&pin) {
            return self.again(LENGTH);
        }
        if *pin != *again {
            return self.again(MISMATCH);
        }
        drop(again);
        let Some(request) = bootstrap(&pin) else {
            return self.again(LENGTH);
        };
        drop(pin);
        let repeated = match self.prepare().await {
            Ok((Binding::Bound, repeated)) => repeated,
            Ok((binding, _)) => {
                self.step = binding.into();
                return Next::Again;
            }
            Err(code) => {
                return self.again(format!(
                    "This computer's password store or your data folder didn't answer ({code}), so the PIN wasn't set. Check that the store is unlocked, then try again."
                ));
            }
        };
        let answer = self.tools.client.request(&request).await.map(drop);
        drop(request);
        match answer {
            Ok(()) => self.read_back(None).await,
            Err(error) if error.may_have_applied() => {
                self.lost = true;
                self.read_back(None).await
            }
            Err(HubError::Exchange(ExchangeError::Refused(refusal)))
                if refusal.code() == "STALE" =>
            {
                if !repeated {
                    // The hub had its owner before any PIN went there from here, so it never took
                    // the code that is kept here.
                    let _ = forget(&self.tools.recovery).await;
                }
                let taken = if self.lost {
                    FIRST_TRY_COUNTS
                } else {
                    HAD_A_PIN
                };
                self.read_back(Some(taken)).await
            }
            Err(error) => self.again(refused(error)),
        }
    }

    /// Everything that has to be there before the hub may get an owner. Also tells whether an earlier
    /// PIN from this computer may have counted, be it one of an earlier run of the app.
    async fn prepare(&mut self) -> Result<(Binding, bool), &'static str> {
        let (recovery, autostart) = (
            self.tools.recovery.clone(),
            self.tools.autostart.clone().zip(self.autostart),
        );
        let (binding, repeated, notes) = blocking(move || {
            let mut notes = Vec::new();
            let binding = recovery.binding()?;
            if binding != Binding::Bound {
                return Ok((binding, false, notes));
            }
            if let Some((autostart, shown)) = autostart
                && shown.enabled
                && autostart.choose(shown.on).is_err()
            {
                notes.push(AUTOSTART_FAILED);
            }
            Ok((binding, recovery.settle()?, notes))
        })
        .await?;
        self.notes = notes;
        Ok((binding, repeated))
    }

    /// Asks the hub how this computer stands. `taken` is what to say if the hub had its PIN before
    /// this attempt.
    async fn read_back(&mut self, taken: Option<&'static str>) -> Next {
        match self.tools.client.status().await {
            Ok(status) if can_approve(&status) => {
                let mut notes = std::mem::take(&mut self.notes);
                notes.extend(taken);
                Next::Open(after_pin(&self.tools.recovery, notes).await)
            }
            Ok(status) if taken.is_some() && !status.confirmed => {
                self.step = Step::Owned;
                Next::Again
            }
            Ok(status) => {
                self.step = Step::Ask;
                self.again(if status.confirmed {
                    NO_APPROVAL
                } else {
                    NOT_SET
                })
            }
            Err(_) if self.step == Step::Unsure => self.again(NO_ANSWER),
            Err(_) => {
                self.step = Step::Unsure;
                Next::Again
            }
        }
    }

    fn again(&mut self, problem: impl Into<String>) -> Next {
        self.problem = Some(problem.into());
        Next::Again
    }
}

pub(super) fn is_pin(text: &str) -> bool {
    PIN_DIGITS.contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit())
}

pub(super) fn can_approve(status: &DeviceStatus) -> bool {
    status.confirmed && status.capabilities.contains(&DeviceCapability::Approve)
}

/// The hub's first PIN. The digits need no escaping.
pub(super) fn bootstrap(pin: &str) -> Option<DeviceRequest> {
    const START: &[u8] = br#"{"pin":""#;
    const END: &[u8] = br#""}"#;
    // Reserved up front, because growing would leave a copy behind.
    let mut body = Zeroizing::new(Vec::with_capacity(START.len() + pin.len() + END.len()));
    body.extend_from_slice(START);
    body.extend_from_slice(pin.as_bytes());
    body.extend_from_slice(END);
    DeviceRequest::new("bootstrap", None, Some(&body)).ok()
}

/// Why the hub surely didn't take the PIN, and what helps.
pub(super) fn refused(error: HubError) -> String {
    let refusal = match error {
        HubError::Exchange(ExchangeError::Refused(refusal)) => refusal.code(),
        _ => "",
    };
    match (error, refusal) {
        (HubError::NoAddress | HubError::Unreachable, _) => "The hub on this computer doesn't answer, so the PIN wasn't set. It may be starting again. Wait a moment, then try again.".into(),
        (HubError::WrongHub, _) => "Something answered in place of your hub, but it isn't your hub. DraftYak told it nothing, and the PIN wasn't set. Quit DraftYak, open it again and try once more.".into(),
        (_, "PIN_INVALID") => "This hub came from a backup and has a PIN already. Type the PIN you used before.".into(),
        (_, "PIN_LOCKED") => "That was the wrong PIN too often. Wait 15 minutes, then try again.".into(),
        (_, "FORBIDDEN") => "The hub doesn't take its first PIN from this computer (FORBIDDEN), and nothing was changed. Quit DraftYak, open it again and try once more.".into(),
        _ => format!("The hub didn't take the PIN ({}), and nothing was changed. Try again.", error.code()),
    }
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
    Block::Text { text: text.into() }
}

impl Panel for PinPanel {
    fn form(&self) -> Form {
        let later = button(LATER, "Not now", Style::Plain);
        let (title, blocks, buttons) = match self.step {
            Step::Ask => {
                let mut blocks = vec![
                    text(
                        "DraftYak asks for this PIN before it sends a message, and nothing goes out without it. Only this window ever asks for it. Keep it in mind: nobody can look it up for you.",
                    ),
                    Block::Secret {
                        name: PIN,
                        label: "PIN",
                        hint: Some("6 to 64 digits"),
                        digits: true,
                        max: *PIN_DIGITS.end(),
                    },
                    Block::Secret {
                        name: AGAIN,
                        label: "PIN again",
                        hint: None,
                        digits: true,
                        max: *PIN_DIGITS.end(),
                    },
                ];
                blocks.extend(self.autostart.map(|shown| {
                    if shown.enabled {
                        Block::Check {
                            name: AUTOSTART,
                            label: shown.text.into(),
                            detail: Some(Text::line(
                                "New mail arrives and scheduled messages go out only while DraftYak runs.",
                            )),
                            required: false,
                            on: shown.on,
                        }
                    } else {
                        text(shown.text)
                    }
                }));
                (
                    "Set your PIN",
                    blocks,
                    vec![button(SET, "Set PIN", Style::Main), later],
                )
            }
            Step::Unsure => (
                "Was your PIN set?",
                vec![text(
                    "The hub's answer got lost, so DraftYak doesn't know yet whether your hub took the PIN. It asks the hub first and doesn't send your PIN a second time.",
                )],
                vec![button(CHECK, "Check again", Style::Main), later],
            ),
            Step::NoCode => (
                "The hub has to start once more",
                vec![text(
                    "Your hub and this computer don't share a recovery code yet, and your hub takes one only before it has a PIN. DraftYak starts the hub again. Then this window comes back.",
                )],
                vec![button(RESTART, "Start the hub again", Style::Main), later],
            ),
            Step::Owned => (
                "Your hub already has a PIN",
                vec![text(
                    "Your hub got its PIN from another device. Open DraftYak on a device that approves messages for this hub, and let it confirm this computer.",
                )],
                vec![button(LATER, "Close", Style::Main)],
            ),
        };
        Form {
            title,
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match (self.step, press.action.as_str()) {
                (_, LATER) => Next::Close,
                (Step::Ask, SET) => self.set(press).await,
                (Step::Unsure, CHECK) => self.read_back(None).await,
                (Step::NoCode, RESTART) => match (self.tools.restart)() {
                    Ok(()) => Next::Close,
                    Err(code) => {
                        self.again(format!("The hub couldn't be started again ({code}). Quit DraftYak and open it again."))
                    }
                },
                _ => Next::Again,
            }
        })
    }
}

#[cfg(test)]
mod tests;
