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
const CHOOSE: &str = "choose";
/// The box that the owner of the hub's own computer has to tick.
const NO_WAY_BACK: &str = "no-way-back";

const NO_WINDOW: &str = "HUB_FORGET_WINDOW_UNAVAILABLE";
/// Such as before the app has looked for the keys.
const UNAVAILABLE: &str = "HUB_FORGET_UNAVAILABLE";
const CHANGED: &str = "The pairing changed while this window was open. Nothing was deleted.";
const UNLOCK_LOOKS: u32 = 25;
const UNLOCK_PAUSE: Duration = Duration::from_millis(200);
const LEAVE_TRIES: usize = 15;
const LEAVE_PAUSE: Duration = Duration::from_millis(200);

/// The hub that runs on this computer itself.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OwnHub {
    Ready,
    /// It starts, or waits for its next start.
    Starting,
    /// It gave up, for the reason with this code.
    Failed(String),
}

/// The app around this window.
pub trait Host: Send + Sync + 'static {
    /// `None` until this device's keys are open.
    fn client(&self) -> Option<Arc<HubClient>>;

    /// Why the keys couldn't be opened, if that was tried.
    fn refusal(&self) -> Option<StoreError>;

    /// `None` while the hub is on another computer, or nobody has said yet where it is.
    fn own_hub(&self) -> Option<OwnHub>;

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
    /// It knows this computer and lets it do nothing yet. On its own computer it then has no PIN.
    Unconfirmed,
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
            Ok(status) if status.confirmed => Self::Known,
            Ok(_) => Self::Unconfirmed,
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
    /// The hub runs here, and this computer isn't one of its devices.
    Apart,
}

impl Matter {
    /// Fails with a code while there is no hub to forget.
    fn of(host: &dyn Host) -> Result<Self, &'static str> {
        let Some(client) = host.client() else {
            return host.refusal().map(Self::Locked).ok_or(UNAVAILABLE);
        };
        let Some(subject) = client.trust().forget_subject() else {
            // A hub that has no owner yet would have taken this computer in before it was ready.
            return match host.own_hub() {
                Some(OwnHub::Ready) => Ok(Self::Apart),
                _ => Err(TrustError::NotPaired.code()),
            };
        };
        Ok(match subject {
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

/// Whether the hub here is off because this computer's keys belong to another one.
fn is_another(hub: &OwnHub) -> bool {
    matches!(hub, OwnHub::Failed(code) if code == HubError::WrongHub.code())
}

/// Once a hub has its owner, it takes no claim from its own computer any more, and the app has no
/// other way to connect the two again. So the hub's own computer gives up its keys only when they
/// are of no use to it any more, or while the hub has no owner.
fn may_forget(host: &dyn Host, matter: &Matter, word: Option<Word>) -> bool {
    let Matter::Decide { subject, .. } = matter else {
        return false;
    };
    let Some(hub) = host.own_hub() else {
        return true;
    };
    !matches!(subject, ForgetSubject::Pairing { .. })
        || is_another(&hub)
        || matches!(
            word,
            Some(Word::Unconfirmed | Word::Revoked | Word::OtherRecord)
        )
}

/// The app refuses to leave while it opens its keys, and that is soon done.
async fn leave(host: &dyn Host) -> Result<(), &'static str> {
    for _ in 0..LEAVE_TRIES {
        if host.leave().is_ok() {
            return Ok(());
        }
        sleep(LEAVE_PAUSE).await;
    }
    host.leave()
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
    /// What the form on show says about the hub, and whether it offers to forget it.
    word: Option<Word>,
    offered: bool,
    heard: Arc<Mutex<Option<Word>>>,
    asking: Option<JoinHandle<()>>,
    problem: Option<String>,
}

impl ForgetPanel {
    fn new(host: Arc<dyn Host>, matter: Matter) -> Self {
        let mut panel = Self {
            host,
            runtime: Handle::current(),
            matter: matter.clone(),
            word: None,
            offered: false,
            heard: Arc::default(),
            asking: None,
            problem: None,
        };
        panel.turn_to(matter);
        panel
    }

    fn turn_to(&mut self, matter: Matter) {
        self.matter = matter;
        self.ask_the_hub();
        self.offered = may_forget(&*self.host, &self.matter, self.word);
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
        self.turn_to(matter);
        self.problem = Some(problem.into());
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
            leave(&*host).await.map_err(Stop::Leaving)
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

    /// Gives the first choice back to a computer without keys. It goes on when the window closes.
    async fn choose_again(&mut self) -> Next {
        if Matter::of(&*self.host) != Ok(Matter::Apart) {
            return self.look_again(CHANGED);
        }
        let host = self.host.clone();
        let choosing = tokio::spawn(async move {
            let stored = host.clone();
            let forgotten = tokio::task::spawn_blocking(move || stored.forget_choice()).await;
            forgotten.unwrap_or(Err(UNAVAILABLE))?;
            leave(&*host).await
        });
        match choosing.await.unwrap_or(Err(UNAVAILABLE)) {
            Ok(()) => Next::Close,
            Err(code) => {
                self.problem = Some(format!(
                    "DraftYak couldn't go back to its first choice ({code})."
                ));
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
            Ok(Matter::Locked(_)) | Err(UNAVAILABLE) => None,
            Ok(Matter::Decide {
                subject: ForgetSubject::Pairing { .. },
                ..
            })
            | Err(_) => Some(Next::Close),
            Ok(matter) => {
                self.turn_to(matter);
                self.problem = None;
                Some(Next::Again)
            }
        }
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

/// A form's title, its blocks and its buttons.
type Parts = (&'static str, Vec<Block>, Vec<Button>);

const FORGET_THIS: &str = "Forget this hub?";
const DAMAGED: &str = "The stored keys can't be used";
const ASKING: &str = "Asking the hub about this computer.";
const NO_SECOND_TIME: &str = "Once a hub has a PIN, this version of DraftYak can't connect the \
                              hub's own computer to it again.";

fn keep() -> Button {
    button(CANCEL, "Keep", Style::Plain)
}

/// For a hub on another computer.
fn decide_elsewhere(subject: &ForgetSubject, word: Option<Word>) -> Parts {
    let (title, mut blocks) = match subject {
        ForgetSubject::Pairing { hub, .. } => {
            (FORGET_THIS, vec![facts("Hub", hub), hub_notice(word)])
        }
        ForgetSubject::Unreadable(error) => (
            DAMAGED,
            vec![
                notice(
                    Tone::Danger,
                    "The keys that this computer keeps for its hub are damaged, so it can't read, \
                     approve or send. Forget the hub here and pair again.",
                ),
                facts("Reason", error.code()),
            ],
        ),
        ForgetSubject::Unfinished => (FORGET_THIS, Vec::new()),
    };
    blocks.extend([
        text(
            "This computer deletes its keys for that hub. To read or approve there again, it has \
             to be paired and confirmed again.",
        ),
        text("The hub keeps its mail and its scheduled messages."),
        text("This computer stays in the hub's list of devices until it is revoked there."),
    ]);
    let forget = button(FORGET, "Forget hub", Style::Danger);
    (title, blocks, vec![keep(), forget])
}

/// On the hub's own computer, while it has no reason to forget the hub.
fn keep_here(subject: &ForgetSubject, word: Option<Word>) -> Parts {
    let mut blocks = Vec::new();
    if let ForgetSubject::Pairing { hub, .. } = subject {
        blocks.push(facts("Hub", hub));
    }
    blocks.extend(own_hub_notice(word));
    blocks.push(text(
        "This is the hub's own computer, so it keeps its keys for the hub.",
    ));
    blocks.push(text(NO_SECOND_TIME));
    let close = button(CANCEL, "Close", Style::Plain);
    ("This computer keeps its hub", blocks, vec![close])
}

/// On the hub's own computer, whose keys are of no use any more or not needed yet.
fn decide_here(subject: &ForgetSubject, word: Option<Word>, hub_is_another: bool) -> Parts {
    let (title, mut blocks) = match subject {
        ForgetSubject::Unreadable(error) => (
            DAMAGED,
            vec![
                notice(
                    Tone::Danger,
                    "The keys that this computer keeps for its hub are damaged. It can't read or \
                     approve anything, and the hub here can't start with them.",
                ),
                facts("Reason", error.code()),
            ],
        ),
        ForgetSubject::Pairing { hub, .. } if hub_is_another => (
            "Forget the old hub?",
            vec![
                facts("Old hub", hub),
                notice(
                    Tone::Danger,
                    "The hub on this computer has another key than the hub that this computer is \
                     paired with, so DraftYak stopped it. Forget the old hub only if you set the \
                     hub up anew or brought back another one yourself.",
                ),
            ],
        ),
        ForgetSubject::Pairing { hub, .. } => {
            let mut blocks = vec![facts("Hub", hub)];
            blocks.extend(own_hub_notice(word));
            (FORGET_THIS, blocks)
        }
        ForgetSubject::Unfinished => (FORGET_THIS, Vec::new()),
    };
    blocks.push(text(
        "This computer deletes its keys for that hub. The mail stored here and the key of the hub \
         here stay.",
    ));
    let go_on = button(GO_ON, "Go on", Style::Danger);
    (title, blocks, vec![keep(), go_on])
}

/// The second look on the hub's own computer.
fn warning() -> Parts {
    (
        "Forget the hub on its own computer?",
        vec![
            notice(
                Tone::Danger,
                &format!(
                    "{NO_SECOND_TIME} If the hub here has one, this computer can't open its mail \
                     any more."
                ),
            ),
            text(
                "Until you choose this computer as the hub again, the hub here is off: it syncs \
                 nothing and sends no scheduled message. After that it goes on for your other \
                 devices, and a hub without a PIN takes this computer back.",
            ),
            Block::Check {
                name: NO_WAY_BACK,
                label: "I know that this computer may not get back to its mail.".into(),
                detail: None,
                required: true,
                on: false,
            },
        ],
        vec![keep(), button(FORGET, "Forget hub", Style::Danger)],
    )
}

/// What is left for a computer whose own hub goes on without it.
fn apart() -> Parts {
    (
        "This computer isn't connected to its hub",
        vec![
            notice(
                Tone::Warning,
                "The hub on this computer runs for your other devices, but this computer isn't one \
                 of them. Go on with another device that the hub trusts.",
            ),
            text(NO_SECOND_TIME),
            text(
                "To connect this computer to a hub on another computer, choose again where your \
                 hub runs. The hub here then stops: it syncs nothing and sends no scheduled \
                 message. The mail stored here stays.",
            ),
        ],
        vec![
            button(CANCEL, "Close", Style::Plain),
            button(CHOOSE, "Choose again", Style::Danger),
        ],
    )
}

fn hub_notice(word: Option<Word>) -> Block {
    let (tone, text) = match word {
        None => (Tone::Info, ASKING),
        Some(Word::Known | Word::Unconfirmed) => (
            Tone::Info,
            "The hub can be reached. Revoke this computer there first: forgetting it here doesn't \
             take it off the hub's list of devices.",
        ),
        Some(Word::Silent) => (
            Tone::Info,
            "The hub can't be reached now. Revoke this computer there later, from another device.",
        ),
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
    notice(tone, text)
}

/// What is wrong with a hub that runs here, if anything is. Whether it answers right now doesn't
/// matter.
fn own_hub_notice(word: Option<Word>) -> Option<Block> {
    let (tone, text) = match word {
        None => (Tone::Info, ASKING),
        Some(Word::Known | Word::Silent) => return None,
        Some(Word::Unconfirmed) => (
            Tone::Info,
            "The hub here has no PIN yet. If you want to use a hub on another computer, forget \
             this one and choose again.",
        ),
        Some(Word::Revoked) => (
            Tone::Warning,
            "The hub doesn't let this computer in any more. Go on with another device that the hub \
             trusts.",
        ),
        Some(Word::OtherKey) => (
            Tone::Danger,
            "The hub's address answers with another key, and no signed notice announced it. Quit \
             DraftYak and open it again.",
        ),
        Some(Word::OtherRecord) => (
            Tone::Warning,
            "The hub's data went back to an earlier state, so it doesn't know this computer as it \
             is now. Go on with another device that the hub trusts.",
        ),
    };
    Some(notice(tone, text))
}

/// A hub that runs here goes on after a failed step, until the app ends.
fn unfinished(hub: Option<OwnHub>) -> &'static str {
    match hub {
        None => {
            "This computer may still have keys for its hub. It reads, approves and sends nothing \
             until they are deleted."
        }
        Some(OwnHub::Ready) => {
            "This computer may still have keys for its hub. Until they are deleted, it can't read \
             or approve anything. The hub here goes on and sends what was approved before, but it \
             can't start again."
        }
        Some(OwnHub::Starting | OwnHub::Failed(_)) => {
            "This computer may still have keys for its hub. Until they are deleted, it can't read \
             or approve anything, and the hub here doesn't start."
        }
    }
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
            Matter::Decide { warned: true, .. } => warning(),
            Matter::Decide { subject, .. } => match self.host.own_hub() {
                None => decide_elsewhere(subject, self.word),
                Some(_) if !self.offered => keep_here(subject, self.word),
                Some(hub) => decide_here(subject, self.word, is_another(&hub)),
            },
            Matter::Unfinished(code) => (
                "Forgetting isn't finished",
                vec![
                    notice(Tone::Danger, unfinished(self.host.own_hub())),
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
            Matter::Apart => apart(),
        };
        let waiting = match &self.matter {
            // A hub that runs here can give up or start again while this form is on show.
            Matter::Decide { warned: false, .. } => {
                self.host.own_hub().is_some() || (self.asking.is_some() && self.word.is_none())
            }
            Matter::Locked(_) | Matter::Apart => true,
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
            let own = self.host.own_hub().is_some();
            self.offered = may_forget(&*self.host, &self.matter, self.word);
            match (press.action.as_str(), self.matter.clone()) {
                (CANCEL, Matter::Decide { .. } | Matter::Locked(_) | Matter::Apart) => Next::Close,
                // The hub can have begun to run here while the window was open.
                (GO_ON | FORGET, Matter::Decide { subject, .. }) if !self.offered => {
                    self.matter = Matter::Decide {
                        subject,
                        warned: false,
                    };
                    Next::Again
                }
                (GO_ON, Matter::Decide { subject, .. }) if own => {
                    self.matter = Matter::Decide {
                        subject,
                        warned: true,
                    };
                    Next::Again
                }
                (FORGET, Matter::Decide { warned: false, .. }) if own => Next::Again,
                (FORGET, Matter::Decide { warned: true, .. })
                    if press.checks.get(NO_WAY_BACK) != Some(&true) =>
                {
                    self.problem =
                        Some("First say that you know what this computer may lose.".into());
                    Next::Again
                }
                (FORGET, Matter::Decide { subject, .. }) => self.forget(subject).await,
                (RETRY, Matter::Unfinished(_)) => self.forget(ForgetSubject::Unfinished).await,
                (RETRY, Matter::Forgotten(_)) => {
                    let left = self.host.leave();
                    self.leave_or_say(left)
                }
                (RETRY, Matter::Locked(_)) => self.unlock().await,
                (CHOOSE, Matter::Apart) => self.choose_again().await,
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
                let offered = may_forget(&*self.host, &self.matter, heard);
                if (self.word, self.offered) == (heard, offered) {
                    return None;
                }
                (self.word, self.offered) = (heard, offered);
                Some(Next::Again)
            }
            // Drawing this form again would empty its box.
            Matter::Decide { warned: true, .. } => None,
            Matter::Locked(_) => self.unlocked(),
            Matter::Apart => (Matter::of(&*self.host) != Ok(Matter::Apart)).then_some(Next::Close),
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
