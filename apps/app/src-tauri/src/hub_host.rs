//! The one owner of this profile's hub: its process, the trust in it and the connection to it. The
//! windows, the tray and Quit all read their state here.

#[cfg(feature = "desktop")]
pub(crate) mod desktop;

use std::{
    io,
    net::{Ipv4Addr, SocketAddr},
    panic::{AssertUnwindSafe, catch_unwind},
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard, PoisonError, Weak, mpsc},
    thread,
    time::Duration,
};

use draftyak_transport::{
    device_request::{DeviceRequest, ExchangeError},
    key_store::StoreError,
};
use serde::Serialize;
use tauri::async_runtime::{self, JoinHandle};
use tokio::{sync::watch, time::timeout};

use crate::{
    device_store::DeviceStore,
    hub_child::{HubLaunch, wire::HubEndpoint},
    shell::Mode,
    shutdown::{DRAIN, HUB_STOP_UNCONFIRMED},
    sidecar::{
        HubFailure, HubStatus, HubSupervisor, Policy, RECOVERY_CODE_REFUSED, StartMaterial,
        StopOutcome,
    },
    transport_adapter::HubClient,
    tray::hub::{HUB_UNAVAILABLE, HubEvents, HubLink, HubState},
    trust::{DeviceReport, HubStanding, HubTrust, TrustError},
};

pub const HUB_ALREADY_STARTED: &str = "HUB_ALREADY_STARTED";
/// Another choice first needs the hub of the last one stopped and forgotten.
pub const HUB_MODE_FIXED: &str = "HUB_MODE_FIXED";
pub const HUB_NOT_STARTED: &str = "HUB_NOT_STARTED";
/// The app ends, and nothing starts any more.
pub const HUB_ENDING: &str = "HUB_ENDING";
pub const HUB_KEY_UNAVAILABLE: &str = "HUB_KEY_UNAVAILABLE";
pub const HUB_ENDED_TOO_OFTEN: &str = "HUB_ENDED_TOO_OFTEN";
pub const HUB_PREPARATION_FAILED: &str = "HUB_PREPARATION_FAILED";
pub const HUB_PREPARATION_TIMED_OUT: &str = "HUB_PREPARATION_TIMED_OUT";

const PREPARED_WITHIN: Duration = Duration::from_secs(120);
const MAX_CODE_BYTES: usize = 64;
/// Quit and the tray wait no longer than this for an answer.
const ANSWERED_WITHIN: Duration = Duration::from_secs(5);
/// A confirmed device asks its hub only every so many times.
const CONFIRMED_ROUNDS: u32 = 10;

pub type Preparation = Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>;

/// Runs once a hub listens and before anything else uses it. An error is a fixed code, and the hub
/// that got it stops.
pub type OnReady = Box<dyn Fn(HubEndpoint, Arc<HubClient>) -> Preparation + Send + Sync>;

/// What belongs to one profile.
pub struct Parts {
    /// Opens the device's keys. That may wait for the owner to unlock a keychain.
    pub store: Box<dyn Fn() -> Result<DeviceStore, StoreError> + Send + Sync>,
    pub launch: Box<dyn Fn() -> Result<HubLaunch, &'static str> + Send + Sync>,
    /// Why there was no start material, if its source can say.
    pub refusal: Box<dyn Fn() -> Option<&'static str> + Send + Sync>,
    pub policy: Policy,
    /// How long until a device asks its hub again whether it is confirmed. Once it is, it asks a
    /// tenth as often, and at once when the hub refuses something.
    pub ask_again: Duration,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HubPhase {
    /// No hub runs here.
    Off,
    Starting,
    /// The hub runs and still opens its data.
    Opening,
    Ready,
    /// The hub ended, and the next start follows by itself.
    Waiting,
    /// Nothing starts by itself any more, for the reason with this fixed code.
    Failed(String),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostState {
    /// `None` until the owner has chosen.
    pub mode: Option<Mode>,
    pub hub: HubPhase,
    pub standing: HubStanding,
}

/// How far this computer is as a device of its hub.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Device {
    /// Not paired.
    None,
    /// The owner has to confirm it.
    Unconfirmed,
    Confirmed,
    /// Its keys can't be read, or forgetting them has to be finished.
    Locked,
    /// The hub doesn't know it any more, or isn't the hub it was paired with.
    Changed,
}

enum Order {
    /// Starts a hub in place of the last one.
    Start,
    /// Lets the running hub finish and ends it.
    Halt,
    Resumed,
    /// As [`Self::Halt`], and answers whether every hub so far is known to be gone.
    End {
        drain: Duration,
        gone: mpsc::Sender<bool>,
    },
    Close,
}

struct Run {
    number: u64,
    /// `None` until the hub is ready for use.
    endpoint: Option<HubEndpoint>,
}

#[derive(Default)]
struct Inner {
    client: Option<Arc<HubClient>>,
    /// Why the device's keys couldn't be opened.
    refused: Option<StoreError>,
    opening: bool,
    /// Numbers the starts of all supervisors in one row.
    starts: u64,
    run: Option<Run>,
    preparation: Option<JoinHandle<()>>,
    /// Stops the last supervisor's hub, or shortens the stop that it is in.
    hurry: Option<Box<dyn Fn(Duration) + Send>>,
    /// The phase that stands while a supervisor is being stopped, whatever that one still says.
    closing: Option<HubPhase>,
    events: Option<Weak<dyn HubEvents>>,
    ended: bool,
}

impl Inner {
    fn standing(&self) -> HubStanding {
        self.client.as_ref().map_or_else(
            || {
                let error = self.refused.unwrap_or(StoreError::Unavailable);
                HubStanding::Unavailable(TrustError::Store(error))
            },
            |client| client.trust().standing(),
        )
    }

    fn is_running(&self, start: u64) -> bool {
        self.closing.is_none() && self.run.as_ref().is_some_and(|run| run.number == start)
    }

    /// From here on nothing in this app reaches the hub of the last start.
    fn withdraw(&mut self) {
        if let Some(run) = &mut self.run {
            run.endpoint = None;
        }
        if let Some(preparation) = &self.preparation {
            preparation.abort();
        }
        if let Some(client) = &self.client {
            let _ = client.set_local_address(None);
        }
    }
}

/// `inner` is never held during anything that waits, because the event loop asks here too.
struct Shared {
    parts: Parts,
    material: Arc<Mutex<Box<dyn StartMaterial>>>,
    on_ready: OnReady,
    inner: Mutex<Inner>,
    state: watch::Sender<HostState>,
    orders: mpsc::Sender<Order>,
}

/// Its thread owns the supervisor, so starting and stopping follow one another. Dropping it ends the
/// hub without a drain.
pub struct HubHost(Arc<Shared>);

impl HubHost {
    pub fn new(
        parts: Parts,
        material: Box<dyn StartMaterial>,
        on_ready: OnReady,
    ) -> io::Result<Self> {
        let (orders, received) = mpsc::channel();
        let inner = Inner::default();
        let state = HostState {
            mode: None,
            hub: HubPhase::Off,
            standing: inner.standing(),
        };
        let shared = Arc::new(Shared {
            parts,
            material: Arc::new(Mutex::new(material)),
            on_ready,
            inner: Mutex::new(inner),
            state: watch::Sender::new(state),
            orders,
        });
        let own = shared.clone();
        thread::Builder::new()
            .name("hub-host".into())
            .spawn(move || own.work(received))?;
        Ok(Self(shared))
    }

    /// Whom to tell about the hub from now on. The host doesn't keep them.
    pub fn attach(&self, events: &Arc<dyn HubEvents>) {
        self.0.inner().events = Some(Arc::downgrade(events));
        events.changed();
    }

    /// `None` until the profile's device store is open.
    pub fn client(&self) -> Option<Arc<HubClient>> {
        self.0.inner().client.clone()
    }

    /// Why the device's keys couldn't be opened, if that was tried.
    pub fn refusal(&self) -> Option<StoreError> {
        self.0.inner().refused
    }

    pub fn state(&self) -> HostState {
        let inner = self.0.inner();
        HostState {
            standing: inner.standing(),
            ..self.0.state.borrow().clone()
        }
    }

    /// Wakes its owner after each change of [`Self::state`] and [`Self::device`].
    pub fn watch(&self) -> watch::Receiver<HostState> {
        self.0.state.subscribe()
    }

    /// Wakes whoever watches, for a change that only the page's answer holds.
    pub fn announce(&self) {
        self.0.state.send_modify(|_| ());
    }

    /// Where the running hub listens, once it is ready.
    pub fn endpoint(&self) -> Option<HubEndpoint> {
        self.0.inner().run.as_ref()?.endpoint
    }

    pub fn device(&self) -> Device {
        let inner = self.0.inner();
        let Some(client) = &inner.client else {
            return inner.refused.map_or(Device::None, |_| Device::Locked);
        };
        match client.trust().standing() {
            HubStanding::Unpaired => Device::None,
            HubStanding::Unavailable(_) => Device::Locked,
            HubStanding::Paired(_) => match client.trust().device() {
                Some(DeviceReport::Unconfirmed) => Device::Unconfirmed,
                Some(DeviceReport::Confirmed) => Device::Confirmed,
                Some(DeviceReport::Changed) => Device::Changed,
                // The own hub is paired before its owner sets the PIN, another one only once it has
                // confirmed this computer.
                None if self.0.mode() == Some(Mode::Hub) => Device::Unconfirmed,
                None => Device::Confirmed,
            },
        }
    }

    /// Whether no hub runs here or is about to, and this computer belongs to none.
    pub fn is_free(&self) -> bool {
        let opening = self.0.inner().opening;
        let idle = matches!(self.state().hub, HubPhase::Off | HubPhase::Failed(_));
        !opening && idle && self.device() == Device::None
    }

    /// Takes the owner's choice, opens the device's keys and starts the hub if it runs here. Returns
    /// before any of that is done. If the keys belong to a hub in the other place, that one counts.
    pub fn start(&self, mode: Mode) -> Result<(), &'static str> {
        let inner = self.0.inner();
        if inner.ended {
            return Err(HUB_ENDING);
        }
        let HostState {
            mode: chosen, hub, ..
        } = self.0.state.borrow().clone();
        if chosen == Some(mode) {
            return Err(HUB_ALREADY_STARTED);
        }
        // A choice that led to nothing may change.
        let idle = !inner.opening
            && matches!(hub, HubPhase::Off | HubPhase::Failed(_))
            && inner.standing() == HubStanding::Unpaired;
        if chosen.is_some() && !idle {
            return Err(HUB_MODE_FIXED);
        }
        self.0.choose(Some(mode));
        self.0.open(inner, HubPhase::Starting)
    }

    /// Starts again, for a hub that gave up or one that has to pair with this computer again. A hub
    /// that runs finishes its work first.
    pub fn restart(&self) -> Result<(), &'static str> {
        let mut inner = self.0.inner();
        if inner.ended {
            return Err(HUB_ENDING);
        }
        if self.0.mode().is_none() {
            return Err(HUB_NOT_STARTED);
        }
        // That start is still to come.
        if inner.opening {
            return Ok(());
        }
        let phase = if inner.run.is_some() {
            HubPhase::Waiting
        } else {
            HubPhase::Starting
        };
        inner.withdraw();
        self.0.order(Order::Halt)?;
        self.0.open(inner, phase)
    }

    /// Tries again what failed. It never disturbs a hub that runs, so a page may ask for it.
    pub fn retry(&self) -> Result<(), &'static str> {
        let state = self.state();
        if matches!(state.hub, HubPhase::Failed(_)) {
            return self.restart();
        }
        if self.device() != Device::Locked {
            return Ok(());
        }
        match self.client() {
            Some(client) => {
                async_runtime::spawn(async move { client.trust().reload().await });
                Ok(())
            }
            None => self.restart(),
        }
    }

    /// Returns to the first choice once the paired hub is forgotten. A hub that runs here finishes
    /// its work and ends.
    pub fn leave(&self) -> Result<(), &'static str> {
        let mut inner = self.0.inner();
        if inner.ended {
            return Err(HUB_ENDING);
        }
        if inner.opening || inner.standing() != HubStanding::Unpaired {
            return Err(HUB_MODE_FIXED);
        }
        inner.withdraw();
        inner.closing = Some(HubPhase::Off);
        self.0.order(Order::Halt)?;
        self.0.choose(None);
        self.0.show(&inner, HubPhase::Off);
        drop(inner);
        self.0.tell(None);
        Ok(())
    }

    /// Asks the running hub on behalf of the tray or Quit.
    fn ask(&self, route: &str, body: Option<&[u8]>) -> Result<Vec<u8>, &'static str> {
        let client = {
            let inner = self.0.inner();
            let ready = inner.run.as_ref().and_then(|run| run.endpoint);
            ready.and(inner.client.clone()).ok_or(HUB_UNAVAILABLE)?
        };
        let request = DeviceRequest::new(route, None, body).map_err(ExchangeError::code)?;
        async_runtime::block_on(async {
            match timeout(ANSWERED_WITHIN, client.request(&request)).await {
                Ok(Ok(answer)) => Ok(answer.body().to_vec()),
                Ok(Err(error)) => Err(error.code()),
                Err(_) => Err(ExchangeError::TimedOut.code()),
            }
        })
    }
}

impl Drop for HubHost {
    fn drop(&mut self) {
        self.0.inner().ended = true;
        let _ = self.0.order(Order::Close);
    }
}

impl HubLink for HubHost {
    fn state(&self) -> HubState {
        let state = self.0.state.borrow();
        if state.mode != Some(Mode::Hub) {
            return HubState::Elsewhere;
        }
        match state.hub {
            HubPhase::Starting | HubPhase::Waiting => HubState::Starting,
            HubPhase::Opening => HubState::Opening,
            HubPhase::Ready => HubState::Running,
            HubPhase::Off | HubPhase::Failed(_) => HubState::Stopped,
        }
    }

    fn scheduled_summary(&self) -> Result<Vec<u8>, &'static str> {
        self.ask("scheduling-outbox", None)
    }

    fn pause_sync(&self, paused: bool) -> Result<(), &'static str> {
        let body: &[u8] = if paused {
            br#"{"paused":true}"#
        } else {
            br#"{"paused":false}"#
        };
        self.ask("sync-pause", Some(body)).map(drop)
    }

    fn resumed(&self) -> Result<(), &'static str> {
        if self.0.inner().run.is_none() {
            return Err(HUB_UNAVAILABLE);
        }
        self.0.order(Order::Resumed)
    }

    fn stop(&self, drain: Duration) -> Result<(), &'static str> {
        let (gone, answer) = mpsc::channel();
        {
            let mut inner = self.0.inner();
            inner.ended = true;
            // A restart gives the hub more time than the app may have now.
            if let Some(hurry) = &inner.hurry {
                hurry(drain);
            }
            self.0.order(Order::End { drain, gone })?;
        }
        match answer.recv() {
            Ok(true) => Ok(()),
            Ok(false) | Err(_) => Err(HUB_STOP_UNCONFIRMED),
        }
    }
}

impl Shared {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn mode(&self) -> Option<Mode> {
        self.state.borrow().mode
    }

    /// The change of the phase that follows announces it.
    fn choose(&self, mode: Option<Mode>) {
        self.state.send_if_modified(|state| {
            state.mode = mode;
            false
        });
    }

    fn order(&self, order: Order) -> Result<(), &'static str> {
        self.orders.send(order).map_err(|_| HUB_UNAVAILABLE)
    }

    /// Announces a phase to everyone who watches. [`Self::tell`] follows once `inner` is free.
    fn show(&self, inner: &Inner, hub: HubPhase) {
        let standing = inner.standing();
        self.state.send_modify(|state| {
            state.hub = hub;
            state.standing = standing;
        });
    }

    fn tell(&self, exited: Option<u64>) {
        let events = self.inner().events.as_ref().and_then(Weak::upgrade);
        if let Some(events) = events {
            if let Some(run) = exited {
                events.exited(run);
            }
            events.changed();
        }
    }

    fn work(self: &Arc<Self>, orders: mpsc::Receiver<Order>) {
        let mut supervisor: Option<HubSupervisor> = None;
        let mut certain = true;
        for order in orders {
            let drain = match &order {
                Order::Resumed => {
                    if let Some(supervisor) = &supervisor {
                        supervisor.resumed();
                    }
                    continue;
                }
                Order::Close => return,
                Order::End { drain, .. } => *drain,
                Order::Start | Order::Halt => DRAIN,
            };
            if let Some(last) = supervisor.take() {
                certain &= last.stop(drain) != StopOutcome::Unconfirmed;
            }
            match order {
                Order::Start => supervisor = self.supervise(),
                Order::End { gone, .. } => {
                    let _ = gone.send(certain);
                }
                _ => {}
            }
        }
    }

    fn supervise(self: &Arc<Self>) -> Option<HubSupervisor> {
        {
            let mut inner = self.inner();
            if inner.ended {
                return None;
            }
            inner.closing = None;
        }
        let started = (self.parts.launch)().and_then(|launch| {
            let material = self.material.clone();
            let (statuses, awake) = (self.clone(), self.clone());
            HubSupervisor::start(
                launch,
                move || {
                    let mut material = material.lock().unwrap_or_else(PoisonError::into_inner);
                    material.start_frame()
                },
                self.parts.policy,
                move |status| statuses.on_status(status),
                move |until| awake.on_keep_awake(until),
            )
            .map_err(|_| "SIDECAR_START_FAILED")
        });
        match started {
            Ok(supervisor) => {
                self.inner().hurry = Some(Box::new(supervisor.hurry()));
                Some(supervisor)
            }
            Err(code) => {
                self.show(&self.inner(), HubPhase::Failed(code.into()));
                self.tell(None);
                None
            }
        }
    }

    /// Opens the device's keys, or reads them again if that failed, and then starts the hub that
    /// runs here. The keys have a thread of their own, because the system may ask the owner first.
    fn open(
        self: &Arc<Self>,
        mut inner: MutexGuard<'_, Inner>,
        phase: HubPhase,
    ) -> Result<(), &'static str> {
        let shared = self.clone();
        let spawned = thread::Builder::new()
            .name("hub-keys".into())
            .spawn(move || shared.opened(shared.keys()));
        inner.opening = spawned.is_ok();
        let phase = match &spawned {
            Ok(_) => phase,
            Err(_) => HubPhase::Failed(HUB_UNAVAILABLE.into()),
        };
        inner.closing = Some(phase.clone());
        self.show(&inner, phase);
        drop(inner);
        self.tell(None);
        spawned.map(drop).map_err(|_| HUB_UNAVAILABLE)
    }

    fn keys(&self) -> Result<Arc<HubClient>, StoreError> {
        let client = self.inner().client.clone();
        let open = || match client {
            Some(client) => {
                if matches!(client.trust().standing(), HubStanding::Unavailable(_)) {
                    let _ = async_runtime::block_on(client.trust().reload());
                }
                Ok(client)
            }
            None => {
                let store = (self.parts.store)()?;
                let trust = async_runtime::block_on(HubTrust::open(store));
                Ok(Arc::new(HubClient::new(trust)))
            }
        };
        catch_unwind(AssertUnwindSafe(open)).unwrap_or(Err(StoreError::Unavailable))
    }

    fn opened(self: &Arc<Self>, keys: Result<Arc<HubClient>, StoreError>) {
        let mut inner = self.inner();
        inner.opening = false;
        if inner.ended {
            return;
        }
        inner.refused = keys.as_ref().err().copied();
        // A wrong choice would keep a paired computer from its hub, and only forgetting that hub
        // would let the owner choose again.
        let paired = keys
            .as_ref()
            .ok()
            .and_then(|client| client.trust().is_paired_here());
        if let Some(here) = paired {
            self.choose(Some(if here { Mode::Hub } else { Mode::Connect }));
        }
        let here = self.mode() == Some(Mode::Hub);
        let phase = match keys {
            Ok(client) => {
                if inner.client.is_none() {
                    self.follow(&client);
                    self.ask_about_device(client.clone());
                    inner.client = Some(client);
                }
                let started = here && self.order(Order::Start).is_ok();
                if started {
                    self.state.borrow().hub.clone()
                } else {
                    HubPhase::Off
                }
            }
            Err(error) if here => HubPhase::Failed(error.code().into()),
            Err(_) => HubPhase::Off,
        };
        inner.closing = Some(phase.clone());
        self.show(&inner, phase);
        drop(inner);
        self.tell(None);
    }

    /// Announces every change of the trust.
    fn follow(self: &Arc<Self>, client: &HubClient) {
        let (shared, mut changes) = (Arc::downgrade(self), client.trust().changes());
        async_runtime::spawn(async move {
            while changes.changed().await.is_ok()
                && let Some(shared) = shared.upgrade()
            {
                let inner = shared.inner();
                let phase = shared.state.borrow().hub.clone();
                shared.show(&inner, phase);
            }
        });
    }

    /// Asks the hub what it knows about this device: at once after a pairing and whenever its last
    /// word is in doubt, and now and then besides.
    fn ask_about_device(self: &Arc<Self>, client: Arc<HubClient>) {
        let (host, every) = (Arc::downgrade(self), self.parts.ask_again);
        let mut doubts = client.trust().doubts();
        async_runtime::spawn(async move {
            let (mut doubted, mut rounds) = (true, 0);
            while host.strong_count() > 0 {
                let confirmed = client.trust().device() == Some(DeviceReport::Confirmed);
                if doubted || !confirmed || rounds >= CONFIRMED_ROUNDS {
                    rounds = 0;
                    doubts.mark_unchanged();
                    let _ = client.status().await;
                }
                doubted = timeout(every, doubts.changed()).await.is_ok();
                rounds += 1;
            }
        });
    }

    fn on_status(self: &Arc<Self>, status: HubStatus) {
        let phase = match status {
            HubStatus::Starting => HubPhase::Starting,
            HubStatus::Opening => HubPhase::Opening,
            HubStatus::Ready(endpoint) => return self.prepare(endpoint),
            HubStatus::Restarting { .. } => HubPhase::Waiting,
            HubStatus::Failed(failure) => HubPhase::Failed(self.failure_code(failure)),
            HubStatus::Stopped(_) => HubPhase::Off,
        };
        let mut inner = self.inner();
        let mut exited = None;
        match phase {
            HubPhase::Starting => {
                inner.starts += 1;
                inner.run = Some(Run {
                    number: inner.starts,
                    endpoint: None,
                });
            }
            HubPhase::Opening | HubPhase::Ready => {}
            HubPhase::Waiting | HubPhase::Failed(_) | HubPhase::Off => {
                inner.withdraw();
                exited = inner.run.take().map(|run| run.number);
            }
        }
        let phase = inner.closing.clone().unwrap_or(phase);
        self.show(&inner, phase);
        drop(inner);
        self.tell(exited);
    }

    fn failure_code(&self, failure: HubFailure) -> String {
        match failure {
            HubFailure::StartMaterial => {
                (self.parts.refusal)().unwrap_or(HUB_KEY_UNAVAILABLE).into()
            }
            HubFailure::RecoveryCode => RECOVERY_CODE_REFUSED.into(),
            HubFailure::TooManyRestarts { code } => code
                .map(hub_code)
                .filter(|code| is_code(code))
                .unwrap_or_else(|| HUB_ENDED_TOO_OFTEN.into()),
            HubFailure::Cleanup => HUB_STOP_UNCONFIRMED.into(),
        }
    }

    fn on_keep_awake(&self, until: Option<u64>) {
        let (run, events) = {
            let inner = self.inner();
            let run = inner.run.as_ref().map(|run| run.number);
            (run, inner.events.as_ref().and_then(Weak::upgrade))
        };
        if let (Some(run), Some(events)) = (run, events) {
            events.keep_awake(run, until);
        }
    }

    fn prepare(self: &Arc<Self>, endpoint: HubEndpoint) {
        let mut inner = self.inner();
        let (Some(start), Some(client)) = (
            inner.run.as_ref().map(|run| run.number),
            inner.client.clone(),
        ) else {
            return;
        };
        if !inner.is_running(start) {
            return;
        }
        let last = inner.preparation.take();
        let shared = self.clone();
        inner.preparation = Some(async_runtime::spawn(async move {
            // An ended preparation may still finish its last step. Two never run side by side.
            if let Some(last) = last {
                let _ = last.await;
            }
            let mut prepared = Prepared {
                shared: &shared,
                start,
                endpoint,
                outcome: Err(HUB_PREPARATION_FAILED),
            };
            let hook = timeout(PREPARED_WITHIN, (shared.on_ready)(endpoint, client.clone()));
            prepared.outcome = match hook.await {
                Ok(Ok(())) if !shared.connect(start, endpoint, &client) => return,
                Ok(outcome) => outcome,
                Err(_) => Err(HUB_PREPARATION_TIMED_OUT),
            };
            // So that the device is known when the hub counts as ready, or else soon after.
            if prepared.outcome.is_ok() && client.status().await.is_err() {
                client.trust().doubt();
            }
        }));
    }

    /// Only the hub that runs now may get the app's requests.
    fn connect(&self, start: u64, endpoint: HubEndpoint, client: &HubClient) -> bool {
        let inner = self.inner();
        let address = SocketAddr::from((Ipv4Addr::LOCALHOST, endpoint.port));
        inner.is_running(start) && client.set_local_address(Some(address)).is_ok()
    }

    fn prepared(&self, start: u64, endpoint: HubEndpoint, outcome: Result<(), &'static str>) {
        let mut inner = self.inner();
        if !inner.is_running(start) {
            return;
        }
        let phase = match outcome {
            Ok(()) => {
                if let Some(run) = &mut inner.run {
                    run.endpoint = Some(endpoint);
                }
                HubPhase::Ready
            }
            Err(code) => {
                let phase = HubPhase::Failed(code.into());
                inner.closing = Some(phase.clone());
                let _ = self.order(Order::Halt);
                phase
            }
        };
        self.show(&inner, phase);
        drop(inner);
        self.tell(None);
    }
}

/// The hub calls its database the store. In this app that is the system's password store.
fn hub_code(code: String) -> String {
    if code.starts_with("STORE_") {
        format!("HUB_{code}")
    } else {
        code
    }
}

/// The form of a fixed code, which the page checks too. The hub's own codes come from its log.
fn is_code(code: &str) -> bool {
    let known = |byte: u8| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_';
    code.starts_with(|first: char| first.is_ascii_uppercase())
        && code.len() <= MAX_CODE_BYTES
        && code.bytes().all(known)
}

/// Gives the outcome of one preparation when it ends, also when the hook panics. After an abort its
/// hub is gone and the outcome counts for nothing.
struct Prepared<'a> {
    shared: &'a Shared,
    start: u64,
    endpoint: HubEndpoint,
    outcome: Result<(), &'static str>,
}

impl Drop for Prepared<'_> {
    fn drop(&mut self) {
        self.shared
            .prepared(self.start, self.endpoint, self.outcome);
    }
}

#[cfg(all(test, not(target_os = "macos"), feature = "native-engine-tests"))]
mod native_engine_tests;
#[cfg(test)]
pub(crate) mod tests;
