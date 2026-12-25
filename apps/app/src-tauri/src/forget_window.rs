//! Forgetting the paired hub, decided in the approval window. The same window says what is wrong when
//! this computer's keys or its hub can't be used, and the one thing that the owner can do about it.

#[cfg(feature = "desktop")]
pub mod native;

use std::{
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use draftyak_transport::{
    device_request::{DeviceStatus, ExchangeError},
    key_store::StoreError,
};
use tokio::{runtime::Handle, task::JoinHandle, time::sleep};

use crate::{
    approval::{
        desk::PANEL_BUSY,
        panel::{Block, Button, Fact, Form, Next, Panel, Press, Style, Tone, Work},
        render::text::Text,
    },
    forget::ForgetSubject,
    transport_adapter::{HubClient, HubError},
    trust::TrustError,
};

const CANCEL: &str = "cancel";
const GO_ON: &str = "go-on";
const FORGET: &str = "forget";
const RETRY: &str = "retry";
/// The box that the owner of the hub's own computer has to tick.
const WAY_BACK: &str = "way-back";

const NO_WINDOW: &str = "HUB_FORGET_WINDOW_UNAVAILABLE";
/// The app hasn't looked for the keys yet.
const NOT_LOOKED: &str = "HUB_FORGET_UNAVAILABLE";
const CHANGED: &str = "The pairing changed while this window was open. Nothing was deleted.";
const UNLOCK_LOOKS: u32 = 25;
const UNLOCK_PAUSE: Duration = Duration::from_millis(200);

/// The app around this window.
pub trait Host: Send + Sync + 'static {
    /// `None` until this device's keys are open.
    fn client(&self) -> Option<Arc<HubClient>>;

    /// Why the keys couldn't be opened, if that was tried.
    fn refusal(&self) -> Option<StoreError>;

    /// Whether this computer runs the hub itself.
    fn runs_the_hub(&self) -> bool;

    /// Tries again to open the keys. It returns before that is done.
    fn retry(&self) -> Result<(), &'static str>;

    /// Deletes the stored choice of where the hub runs, or finds none. It may wait for the disk.
    fn forget_choice(&self) -> Result<(), &'static str>;

    /// Returns to the first choice once the hub is forgotten. A hub that runs here ends. It returns
    /// before that is done.
    fn leave(&self) -> Result<(), &'static str>;
}

/// Asks in the approval window, or says with a fixed code why there is nothing to ask. It needs the
/// app's async runtime.
pub fn open(
    host: &Arc<dyn Host>,
    show: impl FnOnce(Box<dyn Panel>) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let matter = Matter::of(&**host)?;
    let shown = show(Box::new(ForgetPanel::new(host.clone(), matter)));
    shown.map_err(|code| if code == PANEL_BUSY { code } else { NO_WINDOW })
}

/// What the hub said when it was asked about this computer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Word {
    Known,
    /// It lets this computer in no more.
    Revoked,
    /// Its address proves another key, and no signed notice announced it.
    OtherKey,
    /// It knows this computer as another device, or as an earlier state of it.
    OtherRecord,
    Silent,
}

impl Word {
    fn of(answered: &Result<DeviceStatus, HubError>) -> Self {
        match answered {
            Ok(_) => Self::Known,
            Err(HubError::WrongHub) => Self::OtherKey,
            Err(HubError::Trust(TrustError::OtherDevice | TrustError::EarlierEpoch)) => {
                Self::OtherRecord
            }
            // Every paired device may ask for its own status.
            Err(HubError::Exchange(ExchangeError::Refused(refusal)))
                if refusal.code() == "FORBIDDEN" =>
            {
                Self::Revoked
            }
            Err(_) => Self::Silent,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum Matter {
    /// The owner decides. `warned` is the second look on the hub's own computer.
    Decide {
        subject: ForgetSubject,
        warned: bool,
    },
    /// Forgetting stopped at a step, for the reason with this code.
    Unfinished(&'static str),
    /// The keys are gone, but the app didn't return to its first choice.
    Forgotten(&'static str),
    /// The system doesn't give the keys out.
    Locked(StoreError),
}

impl Matter {
    /// Fails with a code while there is no hub to forget.
    fn of(host: &dyn Host) -> Result<Self, &'static str> {
        let Some(client) = host.client() else {
            return host.refusal().map(Self::Locked).ok_or(NOT_LOOKED);
        };
        let subject = client.trust().forget_subject();
        Ok(match subject.ok_or(TrustError::NotPaired.code())? {
            ForgetSubject::Unfinished => Self::Unfinished(TrustError::Forgetting.code()),
            ForgetSubject::Unreadable(StoreError::Unavailable) => {
                Self::Locked(StoreError::Unavailable)
            }
            subject => Self::Decide {
                subject,
                warned: false,
            },
        })
    }
}

/// Where forgetting stopped.
enum Stop {
    Forgetting(TrustError),
    Leaving(&'static str),
}

struct ForgetPanel {
    host: Arc<dyn Host>,
    /// The window may ask for changes from a thread of its own.
    runtime: Handle,
    matter: Matter,
    /// What the form on show says about the hub.
    word: Option<Word>,
    heard: Arc<Mutex<Option<Word>>>,
    asking: Option<JoinHandle<()>>,
    problem: Option<String>,
}

impl ForgetPanel {
    fn new(host: Arc<dyn Host>, matter: Matter) -> Self {
        let mut panel = Self {
            host,
            runtime: Handle::current(),
            matter,
            word: None,
            heard: Arc::default(),
            asking: None,
            problem: None,
        };
        panel.ask_the_hub();
        panel
    }

    fn ask_the_hub(&mut self) {
        self.stop_asking();
        self.word = None;
        self.heard = Arc::default();
        let paired = matches!(
            &self.matter,
            Matter::Decide {
                subject: ForgetSubject::Pairing { .. },
                ..
            }
        );
        if let Some(client) = self.host.client().filter(|_| paired) {
            let heard = self.heard.clone();
            self.asking = Some(self.runtime.spawn(async move {
                let word = Word::of(&client.status().await);
                *heard.lock().unwrap_or_else(PoisonError::into_inner) = Some(word);
            }));
        }
    }

    fn stop_asking(&mut self) {
        if let Some(asking) = self.asking.take() {
            asking.abort();
        }
    }

    /// Shows what there is now, or closes when nothing is left to do.
    fn look_again(&mut self, problem: &str) -> Next {
        let Ok(matter) = Matter::of(&*self.host) else {
            return Next::Close;
        };
        self.matter = matter;
        self.problem = Some(problem.into());
        self.ask_the_hub();
        Next::Again
    }

    fn still_has(&self, subject: &ForgetSubject) -> bool {
        self.host
            .client()
            .is_some_and(|client| client.trust().forget_subject().as_ref() == Some(subject))
    }

    /// Goes on when the window closes, and then still returns to the first choice.
    async fn forget(&mut self, subject: ForgetSubject) -> Next {
        let Some(client) = self.host.client() else {
            return self.look_again(CHANGED);
        };
        let host = self.host.clone();
        let forgetting = tokio::spawn(async move {
            let stored = host.clone();
            client
                .trust()
                .forget_shown(subject, move || stored.forget_choice())
                .await
                .map_err(Stop::Forgetting)?;
            host.leave().map_err(Stop::Leaving)
        });
        match forgetting
            .await
            .unwrap_or(Err(Stop::Forgetting(TrustError::Forgetting)))
        {
            Ok(()) => Next::Close,
            Err(Stop::Leaving(code)) => self.leave_or_say(Err(code)),
            Err(Stop::Forgetting(TrustError::Changed)) => self.look_again(CHANGED),
            Err(Stop::Forgetting(TrustError::NotRecorded)) => self.look_again(
                "Nothing was deleted, because this computer couldn't write into DraftYak's folder.",
            ),
            Err(Stop::Forgetting(error)) => {
                self.matter = Matter::Unfinished(error.code());
                Next::Again
            }
        }
    }

    fn leave_or_say(&mut self, left: Result<(), &'static str>) -> Next {
        match left {
            Ok(()) => Next::Close,
            Err(code) => {
                self.matter = Matter::Forgotten(code);
                Next::Again
            }
        }
    }

    /// The system may ask the owner to unlock the keys, so this looks for a while.
    async fn unlock(&mut self) -> Next {
        if let Err(code) = self.host.retry() {
            self.problem = Some(format!("Trying again didn't work ({code})."));
            return Next::Again;
        }
        for _ in 0..UNLOCK_LOOKS {
            sleep(UNLOCK_PAUSE).await;
            if let Some(next) = self.unlocked() {
                return next;
            }
        }
        self.problem = Some("The keys are still locked.".into());
        Next::Again
    }

    /// `None` while the keys are locked or nobody has looked for them again.
    fn unlocked(&mut self) -> Option<Next> {
        match Matter::of(&*self.host) {
            Ok(Matter::Locked(_)) | Err(NOT_LOOKED) => None,
            Ok(Matter::Decide {
                subject: ForgetSubject::Pairing { .. },
                ..
            })
            | Err(_) => Some(Next::Close),
            Ok(matter) => {
                self.matter = matter;
                self.problem = None;
                Some(Next::Again)
            }
        }
    }

    fn decide_form(&self, subject: &ForgetSubject) -> (&'static str, Vec<Block>, Vec<Button>) {
        let own = self.host.runs_the_hub();
        let mut blocks = Vec::new();
        let title = match subject {
            ForgetSubject::Pairing { hub, .. } => {
                blocks.push(facts("Hub", hub));
                blocks.extend(hub_notice(self.word, own));
                "Forget this hub?"
            }
            ForgetSubject::Unreadable(error) => {
                blocks.push(notice(
                    Tone::Danger,
                    "The keys that this computer keeps for its hub are damaged, so it can't read, \
                     approve or send. Forget the hub here and pair again.",
                ));
                blocks.push(facts("Reason", error.code()));
                "The stored keys can't be used"
            }
            ForgetSubject::Unfinished => "Forget this hub?",
        };
        blocks.push(text(
            "This computer deletes its keys for that hub. To read or approve there again, it has \
             to be paired and confirmed again.",
        ));
        blocks.push(text(if own {
            "This computer runs the hub itself. The mail stored here and the hub's own key stay, \
             but the hub stops."
        } else {
            "The hub keeps its mail and its scheduled messages."
        }));
        blocks.push(text(
            "This computer stays in the hub's list of devices until it is revoked there.",
        ));
        let next = if own {
            button(GO_ON, "Go on", Style::Danger)
        } else {
            button(FORGET, "Forget hub", Style::Danger)
        };
        (
            title,
            blocks,
            vec![button(CANCEL, "Keep", Style::Plain), next],
        )
    }
}

fn text(text: &str) -> Block {
    Block::Text { text: text.into() }
}

fn notice(tone: Tone, text: &str) -> Block {
    Block::Notice {
        tone,
        text: text.into(),
    }
}

fn facts(label: &'static str, value: &str) -> Block {
    Block::Facts {
        facts: vec![Fact {
            label,
            value: Text::line(value),
            note: None,
        }],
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

/// On the hub's own computer it doesn't matter whether the hub answers right now.
fn hub_notice(word: Option<Word>, own: bool) -> Option<Block> {
    let (tone, text) = match word {
        None => (Tone::Info, "Asking the hub about this computer."),
        Some(Word::Known) if !own => (
            Tone::Info,
            "The hub can be reached. Revoke this computer there first: forgetting it here doesn't \
             take it off the hub's list of devices.",
        ),
        Some(Word::Silent) if !own => (
            Tone::Info,
            "The hub can't be reached now. Revoke this computer there later, from another device.",
        ),
        Some(Word::Known | Word::Silent) => return None,
        Some(Word::Revoked) => (
            Tone::Warning,
            "The hub doesn't let this computer in any more. Forget the hub here. To use it here \
             again, pair again.",
        ),
        Some(Word::OtherKey) => (
            Tone::Danger,
            "The hub's address answers with another key, and no signed notice announced it. Forget \
             the hub here and pair again only if you know that the hub was set up anew.",
        ),
        Some(Word::OtherRecord) => (
            Tone::Warning,
            "The hub's data went back to an earlier state, so it doesn't know this computer as it \
             is now. Forget the hub here and pair again.",
        ),
    };
    Some(notice(tone, text))
}

fn unlock_advice() -> &'static str {
    if cfg!(windows) {
        "Windows doesn't give out the keys that it keeps for DraftYak. Sign out of Windows and in \
         again, then try again."
    } else if cfg!(target_os = "macos") {
        "The login keychain is locked, or DraftYak may not use it. Unlock it in Keychain Access, \
         then try again."
    } else {
        "There is no unlocked keyring. Install or unlock one, such as GNOME Keyring or KWallet, \
         then try again."
    }
}

impl Panel for ForgetPanel {
    fn form(&self) -> Form {
        let (title, blocks, buttons) = match &self.matter {
            Matter::Decide { warned: true, .. } => (
                "Forget the hub on its own computer?",
                vec![
                    notice(
                        Tone::Danger,
                        "This computer runs the hub. Afterwards it can open the mail stored here \
                         again only when another approving device confirms it, or with the \
                         recovery code.",
                    ),
                    text(
                        "The hub stops. It syncs nothing and sends no scheduled message until this \
                         computer is chosen as the hub again.",
                    ),
                    Block::Check {
                        name: WAY_BACK,
                        label: "I have another approving device or the recovery code.".into(),
                        detail: None,
                        required: true,
                        on: false,
                    },
                ],
                vec![
                    button(CANCEL, "Keep", Style::Plain),
                    button(FORGET, "Forget hub", Style::Danger),
                ],
            ),
            Matter::Decide { subject, .. } => self.decide_form(subject),
            Matter::Unfinished(code) => (
                "Forgetting isn't finished",
                vec![
                    notice(
                        Tone::Danger,
                        "This computer may still have keys for its hub. It reads, approves and \
                         sends nothing until they are deleted.",
                    ),
                    facts("Reason", code),
                ],
                vec![button(RETRY, "Try again", Style::Main)],
            ),
            Matter::Forgotten(code) => (
                "The hub is forgotten",
                vec![
                    text(
                        "This computer's keys are deleted, but DraftYak couldn't go back to its \
                         first choice.",
                    ),
                    facts("Reason", code),
                ],
                vec![button(RETRY, "Try again", Style::Main)],
            ),
            Matter::Locked(error) => (
                "This computer's keys are locked",
                vec![
                    notice(Tone::Warning, unlock_advice()),
                    text("Nothing is deleted. Once the keys can be read, all goes on as before."),
                    facts("Reason", error.code()),
                ],
                vec![
                    button(CANCEL, "Close", Style::Plain),
                    button(RETRY, "Try again", Style::Main),
                ],
            ),
        };
        let waiting = match &self.matter {
            Matter::Decide { warned: false, .. } => self.asking.is_some() && self.word.is_none(),
            Matter::Locked(_) => true,
            _ => false,
        };
        Form {
            title,
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            let own = self.host.runs_the_hub();
            match (press.action.as_str(), self.matter.clone()) {
                (CANCEL, Matter::Decide { .. } | Matter::Locked(_)) => Next::Close,
                (GO_ON, Matter::Decide { subject, .. }) => {
                    self.matter = Matter::Decide {
                        subject,
                        warned: true,
                    };
                    Next::Again
                }
                // The computer can have become the hub's own while the window was open.
                (FORGET, Matter::Decide { warned: false, .. }) if own => Next::Again,
                (FORGET, Matter::Decide { warned: true, .. })
                    if press.checks.get(WAY_BACK) != Some(&true) =>
                {
                    self.problem = Some(
                        "First say that you have another approving device or the recovery code."
                            .into(),
                    );
                    Next::Again
                }
                (FORGET, Matter::Decide { subject, .. }) => self.forget(subject).await,
                (RETRY, Matter::Unfinished(_)) => self.forget(ForgetSubject::Unfinished).await,
                (RETRY, Matter::Forgotten(_)) => {
                    let left = self.host.leave();
                    self.leave_or_say(left)
                }
                (RETRY, Matter::Locked(_)) => self.unlock().await,
                _ => Next::Again,
            }
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        match &self.matter {
            Matter::Decide { subject, .. } if !self.still_has(subject) => {
                Some(self.look_again(CHANGED))
            }
            Matter::Decide { warned: false, .. } => {
                let heard = *self.heard.lock().unwrap_or_else(PoisonError::into_inner);
                if self.word == heard {
                    return None;
                }
                self.word = heard;
                Some(Next::Again)
            }
            // Drawing this form again would empty its box.
            Matter::Decide { warned: true, .. } => None,
            Matter::Locked(_) => self.unlocked(),
            Matter::Unfinished(_) | Matter::Forgotten(_) => None,
        }
    }

    fn closed(&mut self) {
        self.stop_asking();
    }
}

impl Drop for ForgetPanel {
    fn drop(&mut self) {
        self.stop_asking();
    }
}

#[cfg(test)]
mod tests;
