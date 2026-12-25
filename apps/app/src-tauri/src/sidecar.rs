//! Keeps the bundled hub running: starts it, checks its health, replaces it when it fails and
//! stops it when the app quits.

use std::io;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::hub_child::wire::{ControlFrame, HubEndpoint, HubFrame, StartFrame};
use crate::hub_child::{HubEvent, HubLaunch, HubProcess};

#[cfg(feature = "desktop")]
#[path = "sidecar/desktop.rs"]
pub mod desktop;
#[path = "sidecar/health.rs"]
mod health;
#[path = "sidecar/policy.rs"]
mod policy;

pub use policy::Policy;
use policy::Restarts;

/// The hub's own word for a recovery code that doesn't open what it already holds.
pub const RECOVERY_CODE_REFUSED: &str = "RECOVERY_CODE_REFUSED";

/// The hub's key material could not be read. The hub stays off until the app asks again.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct StartMaterialUnavailable;

/// Supplies the start frame. It is asked again before every start, so that no key has to be kept
/// here. The bootstrap secret stays the same for as long as the app runs. It may take long, as when
/// the system first has to ask the user: it has a thread of its own, which no quit waits for.
pub trait StartMaterial: Send + 'static {
    fn start_frame(&mut self) -> Result<StartFrame, StartMaterialUnavailable>;
}

impl<F> StartMaterial for F
where
    F: FnMut() -> Result<StartFrame, StartMaterialUnavailable> + Send + 'static,
{
    fn start_frame(&mut self) -> Result<StartFrame, StartMaterialUnavailable> {
        self()
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HubStatus {
    Starting,
    /// The hub opens its store, which can take minutes when that is large.
    Opening,
    Ready(HubEndpoint),
    /// The hub ended or stopped answering. The next start follows after this wait.
    Restarting {
        wait: Duration,
        /// The code that the hub gave as the reason.
        code: Option<String>,
    },
    /// The hub is off until the app starts it again.
    Failed(HubFailure),
    Stopped(StopOutcome),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HubFailure {
    StartMaterial,
    /// The hub refused the recovery code of its start. The next start would carry it again.
    RecoveryCode,
    TooManyRestarts {
        code: Option<String>,
    },
    /// Processes of the last run may still be there, so nothing starts beside them by itself.
    Cleanup,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StopOutcome {
    /// The hub finished its work and reported a clean stop.
    Drained,
    /// The hub didn't stop cleanly or in time, so it was ended.
    Ended,
    /// The hub was ended, but it isn't certain that everything it started is gone.
    Unconfirmed,
    NotRunning,
}

enum Signal {
    Material(Result<StartFrame, StartMaterialUnavailable>),
    Hub { run: u64, event: HubEvent },
    Resumed,
    Stop { by: Instant },
}

/// Owns the hub for as long as the app runs. Dropping it ends the hub without a drain.
#[must_use = "dropping the supervisor ends the hub"]
pub struct HubSupervisor {
    signals: mpsc::Sender<Signal>,
    worker: Option<JoinHandle<StopOutcome>>,
}

impl HubSupervisor {
    /// `on_keep_awake` gets the time in milliseconds since 1970 until which the hub needs the
    /// computer awake, or `None` to let it sleep, also when the hub that asked has ended.
    pub fn start(
        launch: HubLaunch,
        material: impl StartMaterial,
        policy: Policy,
        on_change: impl FnMut(HubStatus) + Send + 'static,
        on_keep_awake: impl FnMut(Option<u64>) + Send + 'static,
    ) -> io::Result<Self> {
        let (signals, inbox) = mpsc::channel();
        let supervision = Supervision {
            launch,
            requests: serve_material(material, signals.clone())?,
            policy,
            on_change,
            on_keep_awake,
            awake: false,
            restarts: Restarts::new(policy),
            signals: signals.clone(),
            inbox,
            stop_requested: false,
            run: 0,
        };
        // This one thread starts every hub and outlives it, as Linux needs.
        let worker = thread::Builder::new()
            .name("hub-supervisor".into())
            .spawn(move || supervision.supervise())?;
        Ok(Self {
            signals,
            worker: Some(worker),
        })
    }

    /// Whether it still keeps a hub running. It stops for good after a [`HubFailure`].
    pub fn is_active(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }

    /// Tells the hub that the computer woke up.
    pub fn resumed(&self) {
        let _ = self.signals.send(Signal::Resumed);
    }

    /// Stops the hub as [`Self::stop`] does, but waits for nothing. While a stop runs already, this
    /// shortens it.
    pub fn hurry(&self) -> impl Fn(Duration) + Send + use<> {
        let signals = self.signals.clone();
        move |within| {
            let by = Instant::now() + within;
            let _ = signals.send(Signal::Stop { by });
        }
    }

    /// Lets the hub finish its work and exit, for at most this long, and then ends it.
    pub fn stop(mut self, within: Duration) -> StopOutcome {
        self.finish(within)
    }

    fn finish(&mut self, within: Duration) -> StopOutcome {
        let by = Instant::now() + within;
        let _ = self.signals.send(Signal::Stop { by });
        self.worker
            .take()
            .and_then(|worker| worker.join().ok())
            .unwrap_or(StopOutcome::NotRunning)
    }
}

impl Drop for HubSupervisor {
    fn drop(&mut self) {
        if self.worker.is_some() {
            self.finish(Duration::ZERO);
        }
    }
}

/// Answers each request with a start frame. Nobody waits for this thread: one that is still reading
/// when the supervisor has ended drops what it read.
fn serve_material(
    mut material: impl StartMaterial,
    signals: mpsc::Sender<Signal>,
) -> io::Result<mpsc::Sender<()>> {
    let (requests, asked) = mpsc::channel();
    thread::Builder::new()
        .name("hub-material".into())
        .spawn(move || {
            while asked.recv().is_ok() {
                // Without an answer the supervisor would wait for ever.
                let frame = catch_unwind(AssertUnwindSafe(|| material.start_frame()))
                    .unwrap_or(Err(StartMaterialUnavailable));
                if signals.send(Signal::Material(frame)).is_err() {
                    return;
                }
            }
        })?;
    Ok(requests)
}

enum RunEnd {
    Stop(StopOutcome),
    Failed {
        /// How long the hub was ready.
        ready_for: Duration,
        code: Option<String>,
    },
    GiveUp(HubFailure),
}

struct Supervision<C, K> {
    launch: HubLaunch,
    requests: mpsc::Sender<()>,
    policy: Policy,
    on_change: C,
    on_keep_awake: K,
    awake: bool,
    restarts: Restarts,
    signals: mpsc::Sender<Signal>,
    inbox: mpsc::Receiver<Signal>,
    stop_requested: bool,
    run: u64,
}

impl<C, K> Supervision<C, K>
where
    C: FnMut(HubStatus),
    K: FnMut(Option<u64>),
{
    fn supervise(mut self) -> StopOutcome {
        loop {
            let started = Instant::now();
            let (ready_for, code) = match self.run_once() {
                RunEnd::Stop(outcome) => return self.stopped(outcome),
                RunEnd::GiveUp(failure) => return self.failed(failure),
                RunEnd::Failed { ready_for, code } => (ready_for, code),
            };
            if code.as_deref() == Some(RECOVERY_CODE_REFUSED) {
                return self.failed(HubFailure::RecoveryCode);
            }
            let now = Instant::now();
            // Asking the user for the keys or opening a large store can take longer than the window
            // in which restarts count, so the time until the hub was ready stays out of it.
            self.restarts
                .leave_out((now - started).saturating_sub(ready_for));
            let Some(wait) = self.restarts.next(now, ready_for) else {
                return self.failed(HubFailure::TooManyRestarts { code });
            };
            (self.on_change)(HubStatus::Restarting { wait, code });
            let until = Instant::now() + wait;
            while !self.stop_requested && self.next_signal(until).is_some() {}
            if self.stop_requested {
                return self.stopped(StopOutcome::NotRunning);
            }
        }
    }

    fn stopped(&mut self, outcome: StopOutcome) -> StopOutcome {
        (self.on_change)(HubStatus::Stopped(outcome));
        outcome
    }

    fn failed(&mut self, failure: HubFailure) -> StopOutcome {
        let outcome = match failure {
            HubFailure::Cleanup => StopOutcome::Unconfirmed,
            HubFailure::StartMaterial
            | HubFailure::RecoveryCode
            | HubFailure::TooManyRestarts { .. } => StopOutcome::NotRunning,
        };
        (self.on_change)(HubStatus::Failed(failure));
        outcome
    }

    fn next_signal(&mut self, until: Instant) -> Option<Signal> {
        let wait = until.saturating_duration_since(Instant::now());
        // `signals` keeps the channel open, so without a signal the time is up.
        let signal = self.inbox.recv_timeout(wait).ok()?;
        self.stop_requested |= matches!(signal, Signal::Stop { .. });
        Some(signal)
    }

    /// Waits for the start material, however long that takes, or for a stop.
    fn start_frame(&mut self) -> Result<StartFrame, RunEnd> {
        let mut answer = None;
        if self.requests.send(()).is_err() {
            answer = Some(Err(StartMaterialUnavailable));
        }
        loop {
            // Behind the answer only what is queued already, so that no hub starts after a stop.
            let signal = if answer.is_none() {
                self.inbox.recv().ok()
            } else {
                self.inbox.try_recv().ok()
            };
            match signal {
                Some(Signal::Material(material)) => answer = Some(material),
                Some(Signal::Stop { .. }) => return Err(RunEnd::Stop(StopOutcome::NotRunning)),
                Some(Signal::Hub { .. } | Signal::Resumed) => {}
                None => {
                    let material = answer.and_then(Result::ok);
                    return material.ok_or(RunEnd::GiveUp(HubFailure::StartMaterial));
                }
            }
        }
    }

    fn keep_awake(&mut self, until: Option<u64>) {
        self.awake = until.is_some();
        (self.on_keep_awake)(until);
    }

    fn run_once(&mut self) -> RunEnd {
        (self.on_change)(HubStatus::Starting);
        let start = match self.start_frame() {
            Ok(start) => start,
            Err(end) => return end,
        };
        self.run += 1;
        let run = self.run;
        let signals = self.signals.clone();
        let started = HubProcess::start(&self.launch, start, move |event| {
            let _ = signals.send(Signal::Hub { run, event });
        });
        let Ok(mut hub) = started else {
            return RunEnd::Failed {
                ready_for: Duration::ZERO,
                code: None,
            };
        };
        let mut ready_since = None;
        let outcome = match self.watch(&mut hub, &mut ready_since) {
            Watched::Stop { by } => self.drain(&mut hub, by),
            Watched::Failed => StopOutcome::Ended,
        };
        let ready_for = ready_since.map_or(Duration::ZERO, |since: Instant| since.elapsed());
        // Always, because processes that the hub started can outlive its own exit.
        let ended = hub.end(self.policy.end_within);
        if self.awake {
            self.keep_awake(None);
        }
        if ended.is_err() {
            RunEnd::GiveUp(HubFailure::Cleanup)
        } else if self.stop_requested {
            RunEnd::Stop(outcome)
        } else {
            let code = hub.code();
            RunEnd::Failed { ready_for, code }
        }
    }

    fn watch(&mut self, hub: &mut HubProcess, ready_since: &mut Option<Instant>) -> Watched {
        let mut phase = Phase::Starting;
        let mut next_check = Instant::now() + self.policy.start_within;
        loop {
            match self.next_signal(next_check) {
                Some(Signal::Stop { by }) => return Watched::Stop { by },
                Some(Signal::Resumed) => hub.send(ControlFrame::Resumed),
                Some(Signal::Material(_)) => {}
                Some(Signal::Hub { run, .. }) if run != self.run => {}
                Some(Signal::Hub { event, .. }) => match (event, &phase) {
                    (HubEvent::Frame(HubFrame::KeepAwake(until)), _) => self.keep_awake(until),
                    (HubEvent::Frame(HubFrame::Opening), Phase::Starting) => {
                        let left = self.policy.opens_within(self.launch.store_bytes());
                        phase = Phase::Opening { left };
                        next_check = Instant::now() + left.min(self.policy.health_every);
                        (self.on_change)(HubStatus::Opening);
                    }
                    (HubEvent::Frame(HubFrame::Ready(endpoint)), Phase::Opening { .. }) => {
                        let port = endpoint.port;
                        phase = Phase::Ready { port, misses: 0 };
                        *ready_since = Some(Instant::now());
                        next_check = Instant::now() + self.policy.health_every;
                        (self.on_change)(HubStatus::Ready(endpoint));
                    }
                    // Its output is closed, or the frame has no place here.
                    _ => return Watched::Failed,
                },
                None => {
                    if !matches!(hub.poll_exit(), Ok(None)) {
                        return Watched::Failed;
                    }
                    let mut wait = self.policy.health_every;
                    let goes_on = match &mut phase {
                        Phase::Starting => false,
                        // Not by the clock, which can go on while the computer sleeps.
                        Phase::Opening { left } => {
                            *left = left.saturating_sub(wait);
                            wait = wait.min(*left);
                            !left.is_zero()
                        }
                        Phase::Ready { port, misses } => {
                            let answers = health::answers(*port, self.policy.health_timeout);
                            *misses = if answers { 0 } else { *misses + 1 };
                            *misses < self.policy.health_misses
                        }
                    };
                    if !goes_on {
                        return Watched::Failed;
                    }
                    next_check = Instant::now() + wait;
                }
            }
        }
    }

    // The hub answers a stop only with its exit: code 0 after a clean one.
    fn drain(&mut self, hub: &mut HubProcess, mut by: Instant) -> StopOutcome {
        const EXIT_POLL: Duration = Duration::from_millis(20);
        hub.send(ControlFrame::Shutdown);
        loop {
            match hub.poll_exit() {
                Ok(None) if Instant::now() < by => {}
                Ok(Some(status)) if status.success() => return StopOutcome::Drained,
                _ => return StopOutcome::Ended,
            }
            match self.next_signal(by.min(Instant::now() + EXIT_POLL)) {
                Some(Signal::Stop { by: sooner }) => by = by.min(sooner),
                Some(Signal::Hub {
                    run,
                    event: HubEvent::Frame(HubFrame::KeepAwake(until)),
                }) if run == self.run => self.keep_awake(until),
                _ => {}
            }
        }
    }
}

enum Phase {
    Starting,
    Opening { left: Duration },
    Ready { port: u16, misses: u32 },
}

enum Watched {
    Stop { by: Instant },
    Failed,
}

#[cfg(test)]
#[path = "sidecar/tests.rs"]
mod tests;
