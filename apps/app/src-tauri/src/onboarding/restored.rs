//! The last step of a restore. The hub that came back has the PIN its owner chose for it, but no
//! device may approve messages there before one has shown that PIN. This computer does that, usually
//! by itself. After a crash or a refusal its owner types the PIN once more.

use std::sync::Arc;

use draftyak_transport::device_request::ExchangeError;

use super::{
    blocking,
    done::Done,
    recovery::RecoveryKeeper,
    restore::Tools,
    setup::{LENGTH, PIN_DIGITS, bootstrap, can_approve, is_pin, refused},
    steps::HubStage,
};
use crate::{
    approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Work},
    restore::Restores,
    transport_adapter::{HubClient, HubError},
};

const PIN: &str = "pin";
const CONFIRM: &str = "confirm";
const LATER: &str = "later";

const WRONG: &str = "That isn't the PIN that you chose when you brought your hub back. Try again.";
const OWNED: &str = "Another device was faster and approves messages for this hub now. Go on there. This computer can't be connected to its hub any more.";
const NOT_YET: &str = "The hub didn't let this computer approve messages yet. Type the PIN again.";
const NO_ANSWER: &str = "The hub doesn't answer. Wait a moment, then type the PIN again.";

/// What the owner should know once the hub is back.
pub(super) const NOTES: [&str; 4] = [
    "Your hub is back, but it can't open your accounts yet. Connect each account again and allow it to send again. Your mail and chats come back only after that.",
    "The keys of your AI providers are gone too. Enter them again, and choose again which accounts may use them.",
    "Messages that you had approved or scheduled wait until you approve them again.",
    "Other computers that used this hub have no access to it for now. Let DraftYak on each of them forget the hub, then pair it with a new code from this computer.",
];

/// Shows the hub its PIN and asks how this computer stands then. Showing it twice changes nothing.
/// An error is what to tell the owner.
pub(super) async fn give_pin(client: &HubClient, pin: &str) -> Result<(), String> {
    let request = bootstrap(pin).ok_or(WRONG)?;
    let answer = client.request(&request).await.map(drop);
    drop(request);
    let mut otherwise = NOT_YET;
    match answer {
        Ok(()) => {}
        Err(HubError::Exchange(ExchangeError::Refused(refusal))) if refusal.code() == "STALE" => {
            otherwise = OWNED;
        }
        Err(HubError::Exchange(ExchangeError::Refused(refusal)))
            if refusal.code() == "PIN_INVALID" =>
        {
            return Err(WRONG.into());
        }
        Err(error) if error.may_have_applied() => {}
        Err(error) => return Err(refused(error)),
    }
    match client.status().await {
        Ok(status) if can_approve(&status) => Ok(()),
        Ok(_) => Err(otherwise.into()),
        Err(_) => Err(NO_ANSWER.into()),
    }
}

/// From here on the hub is one like any other. A failure leaves its mark, and the next time that the
/// hub is ready this comes again.
pub(super) async fn finish(restores: &Arc<Restores>, recovery: &Arc<RecoveryKeeper>) {
    let (restores, recovery) = (restores.clone(), recovery.clone());
    let _ = blocking(move || {
        // A code that is still kept here is another hub's, and this one would not start with it.
        recovery.forget()?;
        restores.has_pin();
        Ok(())
    })
    .await;
}

pub(super) struct RestoredPanel {
    tools: Tools,
    problem: Option<String>,
}

impl RestoredPanel {
    pub fn new(tools: Tools, problem: Option<String>) -> Self {
        Self { tools, problem }
    }

    async fn confirm(&self, mut press: Press) -> Result<(), String> {
        let pin = press.typed.remove(PIN).unwrap_or_default();
        drop(press);
        if !is_pin(&pin) {
            return Err(LENGTH.into());
        }
        let ready = self.tools.host.stage() == HubStage::Ready;
        let client = self.tools.host.client().filter(|_| ready);
        let client = client.ok_or(NO_ANSWER)?;
        give_pin(&client, &pin).await
    }
}

impl Panel for RestoredPanel {
    fn form(&self) -> Form {
        let button = |action, label, style| Button {
            action,
            label,
            style,
            enabled: true,
        };
        Form {
            title: "Type the PIN of your hub",
            blocks: vec![
                Block::Text {
                    text: "Your hub is back from its backup. Type the PIN that you chose for it then, so that this computer can approve messages.".into(),
                },
                Block::Secret {
                    name: PIN,
                    label: "PIN",
                    hint: Some("6 to 64 digits"),
                    digits: true,
                    max: *PIN_DIGITS.end(),
                },
            ],
            problem: self.problem.clone(),
            buttons: vec![
                button(CONFIRM, "Confirm", Style::Main),
                button(LATER, "Not now", Style::Plain),
            ],
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match press.action.as_str() {
                LATER => return Next::Close,
                CONFIRM => {}
                _ => return Next::Again,
            }
            if let Err(problem) = self.confirm(press).await {
                self.problem = Some(problem);
                return Next::Again;
            }
            finish(&self.tools.restores, &self.tools.recovery).await;
            Next::Open(Box::new(Done::new(NOTES.to_vec())))
        })
    }
}

#[cfg(test)]
mod tests;
