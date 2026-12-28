//! Connects this computer to a hub on another one. A code opens a consent step in the approval
//! window and nothing more. After the owner's consent native code claims, reveals and shows six
//! numbers to compare, and the hub is trusted only once it says itself that it confirmed this
//! device. The main window learns the [`Stage`] and nothing else.

pub mod connect;
pub mod intake;
#[cfg(feature = "desktop")]
pub mod native;
mod problem;
mod record;
mod session;

use std::{
    fmt,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use draftyak_desktop_pairing::{
    AttemptId, Clock, DeviceRef, Failure, HubEvent, HubLink, NativeError, Pairing, PairingCode,
    Phase, Refusal,
};
use draftyak_transport::{
    CodecError,
    key_store::{HubPairing, StoreError},
    payload::{Payload, Preview, hub_id},
    sas::SasPreview,
};
use serde::Serialize;
use tokio::{runtime::Handle, sync::Notify, task::JoinHandle};
use zeroize::Zeroizing;

use crate::{
    approval::render::text::hidden,
    clipboard::{self, Clipboard},
    instance::{LONGEST_COPY, PairingLink},
    trust::{HubStanding, HubTrust, TrustError},
};
pub use problem::Problem;
use record::{Kept, Records, Waiting};

/// The hub's owner can confirm this device for five minutes after its reveal. The rest is time to
/// hear about it.
const CONFIRM_WITHIN_MS: u64 = 330_000;
/// The longest name that a claim may carry.
const LONGEST_NAME: usize = 64;

/// What the app around it gives the pairing.
pub trait Surroundings: Send + Sync + 'static {
    /// Whether this profile runs a hub of its own.
    fn runs_a_hub(&self) -> bool;
    /// This profile's trust, or `None` until its key store is open.
    fn trust(&self) -> Option<HubTrust>;
    /// The owner wants this profile to connect to a hub elsewhere, so its key store has to be
    /// opened. Returns before that is done, and may be called again.
    fn open(&self);
    /// Why the key store didn't open, or `None` while that isn't known.
    fn refusal(&self) -> Option<StoreError>;
    /// [`Connector::stage`] may answer differently from now on.
    fn changed(&self);
}

/// UTC in milliseconds.
#[derive(Clone)]
pub struct Now(Arc<dyn Fn() -> u64 + Send + Sync>);

impl Now {
    pub fn new(read: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        Self(Arc::new(read))
    }

    pub fn system() -> Self {
        Self::new(|| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()
                .and_then(|since| u64::try_from(since.as_millis()).ok())
                .unwrap_or(0)
        })
    }
}

impl Clock for Now {
    fn now_ms(&self) -> u64 {
        (self.0)()
    }
}

pub struct Setup {
    pub surroundings: Arc<dyn Surroundings>,
    pub clipboard: Arc<dyn Clipboard>,
    /// The folder of the profile that this app holds.
    pub folder: PathBuf,
    /// What the hub's owner sees this computer called.
    pub device_name: String,
    pub now: Now,
    /// Between the first questions to the hub. Later ones get rarer.
    pub pace: Duration,
}

/// All that the main window may know about a pairing.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    None,
    /// The approval window has a code, up to the comparison of the numbers.
    Pairing,
    /// The owner compared the numbers here, and the hub hasn't confirmed this device yet.
    Unconfirmed,
}

struct Code(Payload);

impl PairingCode for Code {
    fn hub_pin(&self) -> [u8; 32] {
        self.0.hub_pin()
    }
    fn hub_name(&self) -> String {
        self.0.preview().name
    }
    fn window_id(&self) -> [u8; 16] {
        self.0.exporter_context()
    }
    fn expires_at_ms(&self) -> u64 {
        self.0.expires_at_ms()
    }
}

/// Native work that ends when this is dropped, and its connection with it.
struct Task(JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Where the hub's answers on one attempt come from.
struct Window {
    link: HubLink,
    hub_pin: [u8; 32],
    id: [u8; 16],
}

struct Attempt {
    id: AttemptId,
    workflow: Pairing<Code, Task, SasPreview, Now>,
    hub: Preview,
    addresses: Vec<String>,
    /// Handed back by the native work once the numbers can be compared.
    claimed: Option<(Window, HubPairing)>,
    /// Why the native work gave up. The workflow itself keeps only that it did.
    failure: Option<Problem>,
}

impl Attempt {
    fn phase(&mut self) -> Phase {
        self.workflow.projection().phase
    }

    fn hub_event(&mut self, window: &Window, event: HubEvent<SasPreview>) -> Result<bool, Refusal> {
        self.workflow
            .hub_event(&window.link, window.hub_pin, window.id, event)
            .map(|completion| completion.is_some())
    }
}

/// What the hub last said to a waiting device, or why it couldn't be asked.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum Heard {
    #[default]
    NotYet,
    /// The hub confirmed this device without all the rights of a computer.
    FewerRights,
    Confirmed,
    Failed(Problem),
}

/// Whether a waiting device asks the hub again.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Follow {
    Again,
    Complete,
    Stop,
}

enum Outcome {
    /// The hub's `DYK-` ID.
    Paired(String),
    Ended(Problem),
}

#[derive(Default)]
struct State {
    kept: Kept,
    /// Numbers the states that are written down.
    written: u64,
    attempt: Option<Attempt>,
    /// Asks the hub about the device in [`Kept::waiting`].
    waiter: Option<Task>,
    /// Numbers the waiters, so that one that was stopped changes nothing.
    turn: u64,
    heard: Heard,
    /// The hub confirmed this device and the trust is storing it.
    completing: bool,
    /// How the last pairing ended, until the owner has seen it.
    outcome: Option<Outcome>,
    /// Why the last code or press did nothing.
    note: Option<Problem>,
    /// The panels that aren't closed yet. A new one is made before an old one gives way to it.
    holders: Vec<u64>,
    panels: u64,
    changes: u64,
}

impl State {
    /// Takes in that an attempt ended, by its deadline too.
    fn settle(&mut self) -> bool {
        let Some(attempt) = &mut self.attempt else {
            return false;
        };
        let problem = match attempt.phase() {
            Phase::Expired => Problem::Expired,
            Phase::Cancelled => Problem::Cancelled,
            Phase::Failed(Failure::Declined) => Problem::NumbersDiffer,
            Phase::Failed(Failure::Mismatch | Failure::OutOfOrder) => Problem::OtherDevice,
            Phase::Failed(Failure::Refused | Failure::Transport) => {
                attempt.failure.unwrap_or(Problem::Unanswered)
            }
            Phase::Idle
            | Phase::AwaitingConsent
            | Phase::Claiming
            | Phase::Revealing
            | Phase::Comparing
            | Phase::AwaitingConfirmation
            | Phase::Confirmed => return false,
        };
        self.attempt = None;
        // Once the owner has compared the numbers, the hub's answer decides and not the time here.
        if self.kept.waiting.is_none() {
            self.outcome = Some(Outcome::Ended(problem));
        }
        true
    }

    /// Whether a pairing is past the owner's consent.
    fn running(&mut self) -> bool {
        self.kept.waiting.is_some()
            || self
                .attempt
                .as_mut()
                .is_some_and(|attempt| attempt.phase() != Phase::AwaitingConsent)
    }

    fn attempt(&mut self, id: AttemptId) -> Option<&mut Attempt> {
        self.attempt.as_mut().filter(|attempt| attempt.id == id)
    }

    fn hold(&mut self, code: &str, now: &Now) -> Result<(), Problem> {
        let payload = Payload::decode(code, now.now_ms()).map_err(Problem::Code)?;
        let (hub, addresses) = (payload.preview(), payload.native_addresses().to_vec());
        let mut workflow = Pairing::with_floor(
            now.clone(),
            CONFIRM_WITHIN_MS,
            self.kept.floor_ms,
            self.kept.spent.iter().copied(),
        );
        let id = workflow
            .stage(Code(payload))
            .map_err(|refusal| match refusal {
                Refusal::Expired => Problem::Code(CodecError::Expired),
                Refusal::CodeUsed => Problem::CodeUsed,
                _ => Problem::Unavailable,
            })?;
        self.attempt = Some(Attempt {
            id,
            workflow,
            hub,
            addresses,
            claimed: None,
            failure: None,
        });
        Ok(())
    }

    /// The hub confirmed the device that waits. The workflow has a say in it as long as it runs:
    /// after its time, and after a restart, the hub's answer is enough.
    fn confirmed(&mut self) -> Result<(), Problem> {
        let Some(waiting) = &self.kept.waiting else {
            return Err(Problem::Cancelled);
        };
        if let Some(mut attempt) = self.attempt.take() {
            let device = DeviceRef::new(waiting.pairing.device_id(), waiting.pairing.epoch());
            let (window, _) = attempt.claimed.take().ok_or(Problem::OtherDevice)?;
            match attempt.hub_event(&window, HubEvent::Confirmed(device)) {
                Ok(true) | Err(Refusal::Expired) => {}
                Ok(false) | Err(_) => return Err(Problem::OtherDevice),
            }
        }
        self.completing = true;
        Ok(())
    }

    /// Ends the wait for the hub's confirmation.
    fn give_up(&mut self, problem: Problem) {
        self.kept.waiting = None;
        self.attempt = None;
        self.outcome = Some(Outcome::Ended(problem));
    }
}

/// What the panel draws, taken at one moment.
enum View {
    Code,
    Consent {
        attempt: AttemptId,
        hub: Preview,
        addresses: Vec<String>,
    },
    Connecting,
    Compare {
        attempt: AttemptId,
        numbers: Zeroizing<String>,
    },
    Waiting {
        hub_id: String,
        /// Only until the app is closed: a restarted one can't work them out again.
        numbers: Option<Zeroizing<String>>,
        heard: Heard,
    },
    Paired {
        hub_id: String,
    },
    Ended(Problem),
}

struct Look {
    view: View,
    note: Option<Problem>,
    changes: u64,
}

struct Shared {
    surroundings: Arc<dyn Surroundings>,
    clipboard: Arc<dyn Clipboard>,
    records: Arc<Records>,
    device_name: String,
    now: Now,
    pace: Duration,
    runtime: Handle,
    /// Wakes a waiting device before its next question is due.
    ask: Arc<Notify>,
    state: Mutex<State>,
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn change<T>(&self, work: impl FnOnce(&mut State) -> T) -> T {
        let result = {
            let mut state = self.state();
            let result = work(&mut state);
            state.settle();
            state.changes += 1;
            result
        };
        self.surroundings.changed();
        result
    }

    /// As [`Self::change`], for the owner's press: what the panel said about an earlier code or press
    /// is over with it.
    fn pressed(&self, work: impl FnOnce(&mut State)) {
        self.change(|state| {
            state.note = None;
            work(state);
        });
    }

    /// Whether this profile can be paired, as far as that is known. Keys that aren't open or can't
    /// be read say nothing yet: the owner's consent has them opened again.
    fn ready(&self) -> Result<(), Problem> {
        if self.surroundings.runs_a_hub() {
            return Err(Problem::HubHere);
        }
        match self.surroundings.trust().map(|trust| trust.standing()) {
            None
            | Some(
                HubStanding::Unpaired
                | HubStanding::Unavailable(TrustError::Store(StoreError::Unavailable)),
            ) => Ok(()),
            Some(HubStanding::Paired(_)) => Err(TrustError::AlreadyPaired.into()),
            Some(HubStanding::Unavailable(error)) => Err(error.into()),
        }
    }

    /// Why there is no trust yet.
    fn locked(&self) -> Problem {
        let refusal = self.surroundings.refusal();
        refusal.map_or(Problem::Unavailable, |error| {
            TrustError::Store(error).into()
        })
    }

    /// Writes the state down beside the caller.
    fn save(self: &Arc<Self>, state: &mut State) {
        state.written += 1;
        let (number, kept) = (state.written, state.kept.clone());
        let (records, shared) = (self.records.clone(), Arc::downgrade(self));
        self.runtime.spawn_blocking(move || {
            if records.write(number, &kept).is_err()
                && let Some(shared) = shared.upgrade()
            {
                shared.change(|state| state.note = Some(Problem::Record));
            }
        });
    }

    /// Asks about the device in [`Kept::waiting`] from now on, if there is one.
    fn begin_waiting(self: &Arc<Self>, state: &mut State) {
        let Some(waiting) = state.kept.waiting.clone() else {
            return;
        };
        state.turn += 1;
        state.heard = Heard::default();
        let work = session::wait(Arc::downgrade(self), state.turn, waiting);
        state.waiter = Some(Task(self.runtime.spawn(work)));
    }

    /// The hub accepted the claim, so the code is spent. Returns what has to be written down
    /// before the reveal.
    fn claimed(&self, window: &Window, device: DeviceRef) -> Result<(u64, Kept), Problem> {
        self.change(|state| {
            let attempt = state.attempt.as_mut().ok_or(Problem::Cancelled)?;
            attempt
                .hub_event(window, HubEvent::ClaimAccepted(device))
                .map_err(|_| Problem::Cancelled)?;
            state.kept.spent = attempt.workflow.spent_codes();
            state.kept.floor_ms = attempt.workflow.clock_floor_ms();
            state.written += 1;
            Ok((state.written, state.kept.clone()))
        })
    }

    fn revealed(&self, window: Window, pairing: HubPairing, numbers: SasPreview) {
        self.change(|state| {
            if let Some(attempt) = &mut state.attempt
                && attempt
                    .hub_event(&window, HubEvent::RevealAccepted(numbers))
                    .is_ok()
            {
                attempt.claimed = Some((window, pairing));
            }
        });
    }

    fn failed(&self, window: &Window, problem: Problem) {
        let event = match problem {
            Problem::Refused(_) => HubEvent::Refused,
            _ => HubEvent::Disconnected,
        };
        self.change(|state| {
            if let Some(attempt) = &mut state.attempt
                && attempt.hub_event(window, event).is_ok()
            {
                attempt.failure = Some(problem);
            }
        });
    }

    /// Takes in what the hub said about the waiting device, or why it said nothing.
    fn heard(self: &Arc<Self>, turn: u64, heard: Heard) -> Follow {
        let now = self.now.now_ms();
        let runs_a_hub = self.surroundings.runs_a_hub();
        let mut state = self.state();
        state.settle();
        let Some(until_ms) = state.kept.waiting.as_ref().map(|waiting| waiting.until_ms) else {
            return Follow::Stop;
        };
        if state.turn != turn || state.completing {
            return Follow::Stop;
        }
        let end = match heard {
            _ if runs_a_hub => Some(Problem::HubHere),
            Heard::Confirmed => state.confirmed().err(),
            Heard::NotYet if now > until_ms => Some(Problem::Expired),
            Heard::Failed(problem) if problem.ends_waiting() => Some(problem),
            _ => None,
        };
        let follow = match end {
            Some(problem) => {
                state.give_up(problem);
                self.save(&mut state);
                Follow::Stop
            }
            None if heard == Heard::Confirmed => Follow::Complete,
            None if heard == state.heard => return Follow::Again,
            None => {
                state.heard = heard;
                Follow::Again
            }
        };
        state.changes += 1;
        drop(state);
        self.surroundings.changed();
        follow
    }

    /// The trust stored the confirmed hub, or `stored` says why not.
    fn completed(self: &Arc<Self>, stored: Result<(), Problem>) -> Follow {
        self.change(|state| {
            state.completing = false;
            match (stored, state.kept.waiting.take()) {
                (Ok(()), Some(waiting)) => {
                    state.outcome = Some(Outcome::Paired(hub_id(&waiting.hub_pin)));
                }
                (Err(problem), Some(waiting)) if !problem.ends_waiting() => {
                    state.kept.waiting = Some(waiting);
                    state.heard = Heard::Failed(problem);
                    return Follow::Again;
                }
                (Err(problem), _) => state.give_up(problem),
                (Ok(()), None) => {}
            }
            self.save(state);
            Follow::Stop
        })
    }
}

/// The one pairing of this profile. All clones share it.
#[derive(Clone)]
pub struct Connector(Arc<Shared>);

impl fmt::Debug for Connector {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Connector([redacted])")
    }
}

impl Connector {
    /// Reads what earlier starts left and, when a device still waits for its hub, asks that hub.
    /// Runs inside the async runtime that does the native work.
    pub async fn open(setup: Setup) -> Self {
        let records = Arc::new(Records::new(&setup.folder));
        let now = setup.now.now_ms();
        let reading = records.clone();
        let kept = tokio::task::spawn_blocking(move || reading.read(now))
            .await
            .unwrap_or_else(|_| Kept::unknown(now));
        let shared = Arc::new(Shared {
            surroundings: setup.surroundings,
            clipboard: setup.clipboard,
            records,
            device_name: device_name(&setup.device_name),
            now: setup.now,
            pace: setup.pace,
            runtime: Handle::current(),
            ask: Arc::default(),
            state: Mutex::new(State {
                kept,
                ..State::default()
            }),
        });
        shared.begin_waiting(&mut shared.state());
        Self(shared)
    }

    pub fn stage(&self) -> Stage {
        let mut state = self.0.state();
        if state.settle() {
            state.changes += 1;
        }
        if state.kept.waiting.is_some() {
            Stage::Unconfirmed
        } else if state.attempt.is_some() {
            Stage::Pairing
        } else {
            Stage::None
        }
    }

    /// Asks the hub about a waiting device at once, for example after the computer slept.
    pub fn ask_now(&self) {
        self.0.ask.notify_one();
    }

    /// The owner wants to hear from the hub now. What it said before no longer counts.
    fn ask_again(&self) {
        self.0.pressed(|state| state.heard = Heard::NotYet);
        self.ask_now();
    }

    /// Reads a code and holds it for the owner's consent. Nothing connects. The newest code takes
    /// the place of one that still waits for consent, and no code disturbs a pairing that runs.
    pub fn offer(&self, code: &str) -> Result<(), Problem> {
        let ready = self.0.ready();
        self.0.change(|state| {
            if state.running() {
                state.note = Some(Problem::Busy);
                return Err(Problem::Busy);
            }
            state.attempt = None;
            state.outcome = None;
            state.note = None;
            let held = ready.and_then(|()| state.hold(code, &self.0.now));
            match held {
                Ok(()) => {}
                Err(problem @ (Problem::Code(_) | Problem::CodeUsed)) => {
                    state.note = Some(problem);
                }
                Err(problem) => state.outcome = Some(Outcome::Ended(problem)),
            }
            held
        })
    }

    /// Takes the code that the owner copied, as [`Self::offer`] does. What this says about anything
    /// else gives nothing of it away.
    async fn paste(&self) {
        let problem = match self.0.clipboard.text(LONGEST_COPY).await {
            Ok(text) => match text.and_then(|text| PairingLink::from_copy(&text).ok()) {
                Some(link) => {
                    // The next form says what came of it.
                    let _ = self.offer(link.code());
                    return;
                }
                None => Problem::NoCode,
            },
            Err(clipboard::Unavailable) => Problem::Clipboard,
        };
        self.0.change(|state| {
            // A link may have come in meanwhile, and then its consent is what the form shows.
            if state.attempt.is_none() {
                state.note = Some(problem);
            }
        });
    }

    /// Whether there is something to show, or a reason why not.
    fn openable(&self) -> Result<(), Problem> {
        if self.stage() == Stage::None {
            self.0.ready()?;
        }
        Ok(())
    }

    /// The owner's consent to connect to the hub of this attempt.
    fn consent(&self, id: AttemptId) {
        let ready = self.0.ready();
        self.0.pressed(|state| {
            let Some(attempt) = state.attempt(id) else {
                return;
            };
            match ready {
                Ok(()) => {
                    let shared = Arc::downgrade(&self.0);
                    // A code whose time is over ends the attempt here.
                    let _ = attempt.workflow.consent(id, |code, link| {
                        let window = Window {
                            link,
                            hub_pin: code.0.hub_pin(),
                            id: code.0.exporter_context(),
                        };
                        let work = session::pair(shared, code.0, window);
                        Ok::<_, NativeError>(Task(self.0.runtime.spawn(work)))
                    });
                }
                Err(problem) => {
                    state.attempt = None;
                    state.outcome = Some(Outcome::Ended(problem));
                }
            }
        });
    }

    /// The owner says that both screens show the same numbers. The hub still has to confirm.
    fn numbers_match(&self, id: AttemptId) {
        self.0.pressed(|state| {
            let Some(attempt) = state.attempt(id) else {
                return;
            };
            let deadline = attempt.workflow.projection().deadline_ms;
            let (Some(until_ms), Some((window, pairing))) = (deadline, &attempt.claimed) else {
                return;
            };
            let waiting = Waiting {
                hub_pin: window.hub_pin,
                pairing: pairing.clone(),
                until_ms,
            };
            if attempt.workflow.acknowledge(id).is_ok() {
                state.kept.waiting = Some(waiting);
                self.0.save(state);
                self.0.begin_waiting(state);
            }
        });
    }

    fn numbers_differ(&self, id: AttemptId) {
        self.0.pressed(|state| {
            if let Some(attempt) = state.attempt(id) {
                let _ = attempt.workflow.decline(id);
            }
        });
    }

    /// Ends whatever goes on, also a device that waits for its hub. A hub whose confirmation is
    /// being stored at this moment stays.
    fn stop(&self) {
        self.0.pressed(|state| {
            if state.completing {
                return;
            }
            let waited = state.kept.waiting.take().is_some();
            if let Some(attempt) = &mut state.attempt {
                let _ = attempt.workflow.cancel(attempt.id);
            }
            if waited {
                state.waiter = None;
                state.give_up(Problem::Cancelled);
                self.0.save(state);
            }
        });
    }

    /// Back to the first step, for another code.
    fn begin_again(&self) {
        self.0.pressed(|state| {
            if !state.running() {
                state.attempt = None;
            }
            state.outcome = None;
        });
    }

    fn panel(&self) -> connect::Connect {
        let ticket = {
            let mut state = self.0.state();
            state.panels += 1;
            let ticket = state.panels;
            state.holders.push(ticket);
            ticket
        };
        self.ask_now();
        connect::Connect::new(self.clone(), ticket)
    }

    fn is_shown(&self) -> bool {
        !self.0.state().holders.is_empty()
    }

    /// The panel with this number is gone. What the owner hasn't agreed to until then ends with
    /// the last one. A device whose numbers were compared goes on waiting for its hub.
    fn let_go(&self, ticket: u64) {
        self.0.change(|state| {
            state.holders.retain(|holder| *holder != ticket);
            if !state.holders.is_empty() {
                return;
            }
            state.note = None;
            state.outcome = None;
            if state.kept.waiting.is_none() {
                if let Some(attempt) = &mut state.attempt {
                    let _ = attempt.workflow.cancel(attempt.id);
                }
                state.attempt = None;
            }
        });
    }

    fn changes(&self) -> u64 {
        let mut state = self.0.state();
        if state.settle() {
            state.changes += 1;
        }
        state.changes
    }

    fn look(&self) -> Look {
        let mut state = self.0.state();
        if state.settle() {
            state.changes += 1;
        }
        let state = &mut *state;
        let numbers = state.attempt.as_mut().and_then(|attempt| {
            let numbers = attempt.workflow.comparison(attempt.id).ok()?;
            Some(Zeroizing::new(numbers.sas().to_owned()))
        });
        let view = match (&state.kept.waiting, &mut state.attempt, &state.outcome) {
            (Some(waiting), _, _) => View::Waiting {
                hub_id: hub_id(&waiting.hub_pin),
                numbers,
                heard: state.heard,
            },
            (None, Some(attempt), _) => match (attempt.phase(), numbers) {
                (Phase::AwaitingConsent, _) => View::Consent {
                    attempt: attempt.id,
                    hub: attempt.hub.clone(),
                    addresses: attempt.addresses.clone(),
                },
                (Phase::Comparing, Some(numbers)) => View::Compare {
                    attempt: attempt.id,
                    numbers,
                },
                _ => View::Connecting,
            },
            (None, None, Some(Outcome::Paired(hub_id))) => View::Paired {
                hub_id: hub_id.clone(),
            },
            (None, None, Some(Outcome::Ended(problem))) => View::Ended(*problem),
            (None, None, None) => View::Code,
        };
        Look {
            view,
            note: state.note,
            changes: state.changes,
        }
    }
}

/// A name that every claim may carry: one line of visible characters.
fn device_name(name: &str) -> String {
    let visible: String = name
        .chars()
        .filter(|ch| !hidden(*ch) && (*ch == ' ' || !ch.is_whitespace()))
        .take(LONGEST_NAME)
        .collect();
    let visible = visible.trim();
    if visible.is_empty() {
        "Computer".to_owned()
    } else {
        visible.to_owned()
    }
}

#[cfg(test)]
mod tests;
