//! Real processes of the scripted hub, synthetic stores and real pinned connections on this machine.

use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::Instant,
};

use draftyak_transport::key_store::{HubPairing, testing::TestStore};
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use super::*;
use crate::{
    hub_child::wire::StartFrame,
    shutdown::{Ending, tests::power},
    sidecar::StartMaterialUnavailable,
    transport_adapter::tests::{
        DEVICE, PROFILE,
        hub::{Hub, HubKey},
        opened, paired, status,
    },
    tray::tests::{answer, item},
};

const PATIENCE: Duration = Duration::from_secs(60);
/// What the scripted hub asks for.
const UNTIL: Option<u64> = Some(1_800_000_000_000);

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

/// The data folder of a profile, with what its hub does in each run, and the profile's device store.
pub(crate) struct Scene {
    data: PathBuf,
    records: TestStore,
}

impl Scene {
    pub(crate) fn new(runs: &[&str]) -> Self {
        let data = env::temp_dir().join(format!(
            "DYTEST-host-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&data).unwrap();
        let scene = Self {
            data,
            records: TestStore::new(),
        };
        scene.plan(runs, &Value::Null);
        scene
    }

    fn plan(&self, runs: &[&str], peer: &Value) {
        let reader = root().join("../../hub/src/kernel/sidecar-input.ts");
        let plan = json!({ "runs": runs, "reader": reader, "peer": peer });
        fs::write(self.data.join("plan.json"), plan.to_string()).unwrap();
    }

    /// Pairs this computer with its own hub, which plays `script` once it runs.
    fn own_hub(&self, script: Value) -> Hub {
        let key = HubKey::new();
        let certificate = async_runtime::block_on(async {
            let trust = opened(&self.records, PROFILE).await;
            let attempted = trust.begin_pairing(key.pin()).await.unwrap();
            let certificate = attempted.transport_spki_hash();
            let pairing = HubPairing::new(DEVICE, 3, &[]).unwrap();
            trust.complete_pairing(attempted, pairing).await.unwrap();
            certificate
        });
        let hub = key.serve(certificate, script);
        let port = hub.address.parse::<SocketAddr>().unwrap().port();
        let hid: String = key.pin().iter().map(|byte| format!("{byte:02x}")).collect();
        self.plan(&["serve"], &json!({ "port": port, "hid": hid }));
        hub
    }

    fn parts(&self) -> Parts {
        let (records, data) = (self.records.clone(), self.data.clone());
        Parts {
            store: Box::new(move || records.open(PROFILE).map(DeviceStore::from)),
            launch: Box::new(move || Ok(launch(&data))),
            refusal: Box::new(|| None),
            policy: Policy {
                first_wait: Duration::from_millis(50),
                longest_wait: Duration::from_millis(100),
                ..Policy::default()
            },
            ask_again: Duration::from_secs(3600),
        }
    }

    pub(crate) fn host(&self, on_ready: OnReady) -> HubHost {
        HubHost::new(self.parts(), Box::new(material), on_ready).unwrap()
    }

    /// How often the hubs of this profile noted `event`.
    pub(crate) fn count(&self, event: &str) -> usize {
        let journal = fs::read_to_string(self.data.join("journal.txt")).unwrap_or_default();
        journal.matches(&format!(r#"{{"event":"{event}""#)).count()
    }

    fn wait_for(&self, event: &str, count: usize) {
        until(event, || self.count(event) >= count);
    }
}

impl Drop for Scene {
    fn drop(&mut self) {
        let by = Instant::now() + PATIENCE;
        // Windows removes a folder only once the last handle in it is closed.
        while fs::remove_dir_all(&self.data).is_err() && Instant::now() < by {
            thread::sleep(Duration::from_millis(50));
        }
    }
}

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn launch(data: &Path) -> HubLaunch {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let node = env::split_paths(&env::var_os("PATH").unwrap())
        .map(|folder| folder.join(name))
        .find(|file| file.is_file())
        .expect("Node.js on the search path");
    let entry = root().join("tests/sidecar/hub.mjs");
    HubLaunch::new(&node, &entry, data, env::vars_os()).unwrap()
}

/// A host of a new profile whose hub can't start.
#[cfg(all(windows, feature = "native-engine-tests"))]
pub(crate) fn idle() -> HubHost {
    let records = TestStore::new();
    let parts = Parts {
        store: Box::new(move || records.open(PROFILE).map(DeviceStore::from)),
        launch: Box::new(|| Err("DYTEST_NO_HUB")),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: Duration::from_secs(3600),
    };
    HubHost::new(parts, Box::new(material), accept()).unwrap()
}

fn material() -> Result<StartFrame, StartMaterialUnavailable> {
    Ok(StartFrame::new(&[0x5a; 32], &[1; 16], None))
}

pub(crate) fn accept() -> OnReady {
    Box::new(|_, _| Box::pin(async { Ok(()) }))
}

fn until(what: &str, mut happened: impl FnMut() -> bool) {
    let by = Instant::now() + PATIENCE;
    while !happened() {
        assert!(Instant::now() < by, "still waiting: {what}");
        thread::sleep(Duration::from_millis(10));
    }
}

fn reached(host: &HubHost, expected: &HubPhase) {
    let mut states = host.watch();
    let phase = states.wait_for(|state| state.hub == *expected);
    let found = async_runtime::block_on(async { timeout(PATIENCE, phase).await.is_ok() });
    assert!(found, "{expected:?} instead of {:?}", host.state());
}

pub(crate) fn ready(host: &HubHost) -> HubEndpoint {
    reached(host, &HubPhase::Ready);
    host.endpoint().unwrap()
}

fn failed(host: &HubHost, code: &str) {
    reached(host, &HubPhase::Failed(code.into()));
    assert_eq!(HubLink::state(host), HubState::Stopped);
}

fn shown(host: &HubHost, expected: Device) {
    let mut states = host.watch();
    let shows = async {
        while host.device() != expected {
            states.changed().await.unwrap();
        }
    };
    let found = async_runtime::block_on(async { timeout(PATIENCE, shows).await.is_ok() });
    assert!(found, "{expected:?} instead of {:?}", host.device());
}

#[derive(Debug, Eq, PartialEq)]
enum Told {
    Awake(u64, Option<u64>),
    Exited(u64),
}

struct Listener(mpsc::Sender<Told>);

impl HubEvents for Listener {
    fn keep_awake(&self, run: u64, until_ms: Option<u64>) {
        let _ = self.0.send(Told::Awake(run, until_ms));
    }

    fn exited(&self, run: u64) {
        let _ = self.0.send(Told::Exited(run));
    }

    fn changed(&self) {}
}

fn listen(host: &HubHost) -> (Arc<dyn HubEvents>, mpsc::Receiver<Told>) {
    let (sender, told) = mpsc::channel();
    let events: Arc<dyn HubEvents> = Arc::new(Listener(sender));
    host.attach(&events);
    (events, told)
}

#[test]
fn before_the_first_choice_no_hub_runs_and_every_call_is_refused() {
    let scene = Scene::new(&["serve"]);
    let host = scene.host(accept());
    let state = host.state();
    assert_eq!((state.mode, state.hub), (None, HubPhase::Off));
    assert_eq!(HubLink::state(&host), HubState::Elsewhere);
    assert_eq!(host.device(), Device::None);
    assert!(host.is_free());
    assert!(host.client().is_none() && host.endpoint().is_none());
    assert_eq!(host.scheduled_summary(), Err(HUB_UNAVAILABLE));
    assert_eq!(host.pause_sync(true), Err(HUB_UNAVAILABLE));
    assert_eq!(host.resumed(), Err(HUB_UNAVAILABLE));
    assert_eq!(host.restart(), Err(HUB_NOT_STARTED));
    assert_eq!(host.retry(), Ok(()), "nothing failed");
    let changes = host.watch();
    assert!(!changes.has_changed().unwrap());
    host.announce();
    assert!(changes.has_changed().unwrap());
    assert_eq!(host.stop(DRAIN), Ok(()), "nothing to stop");
    assert_eq!(host.start(Mode::Hub), Err(HUB_ENDING));
    assert_eq!(scene.count("started"), 0);
}

#[test]
fn a_killed_hub_is_back_soon_and_every_start_has_its_own_number() {
    let scene = Scene::new(&["crash+awake", "serve+awake"]);
    let mut parts = scene.parts();
    parts.policy = Policy::default();
    let host = HubHost::new(parts, Box::new(material), accept()).unwrap();
    let (_events, told) = listen(&host);
    let next = || told.recv_timeout(PATIENCE).unwrap();
    host.start(Mode::Hub).unwrap();
    assert_eq!(next(), Told::Awake(1, UNTIL));
    assert_eq!(next(), Told::Awake(1, None));
    assert_eq!(next(), Told::Exited(1));
    let killed = Instant::now();
    assert_eq!(host.endpoint(), None);
    assert_eq!(HubLink::state(&host), HubState::Starting);
    ready(&host);
    assert!(killed.elapsed() < Duration::from_secs(60));
    assert_eq!(next(), Told::Awake(2, UNTIL));
    host.resumed().unwrap();
    scene.wait_for("resumed", 1);
    assert_eq!(scene.count("started"), 2);
}

#[test]
fn a_late_answer_of_an_earlier_hub_changes_nothing() {
    let scene = Scene::new(&[]);
    let host = scene.host(Box::new(|_, _| Box::pin(std::future::pending())));
    host.start(Mode::Connect).unwrap();
    until("the keys", || host.client().is_some());
    let (client, shared) = (host.client().unwrap(), &host.0);
    let (_events, told) = listen(&host);
    let endpoint = HubEndpoint {
        port: 4711,
        hid: [7; 32],
    };
    shared.inner().closing = None;
    shared.on_status(HubStatus::Starting);
    shared.on_status(HubStatus::Ready(endpoint));
    let again = HubStatus::Restarting {
        wait: Duration::ZERO,
        code: None,
    };
    shared.on_status(again);
    assert_eq!(told.try_recv(), Ok(Told::Exited(1)));
    shared.on_keep_awake(UNTIL);
    assert!(told.try_recv().is_err(), "no hub runs that could ask");

    shared.on_status(HubStatus::Starting);
    shared.prepared(1, endpoint, Ok(()));
    shared.prepared(1, endpoint, Err("DYTEST_LATE"));
    assert!(!shared.connect(1, endpoint, &client));
    assert_eq!(host.state().hub, HubPhase::Starting);
    assert_eq!(host.endpoint(), None);
    shared.on_keep_awake(UNTIL);
    assert_eq!(told.try_recv(), Ok(Told::Awake(2, UNTIL)));
    shared.prepared(2, endpoint, Ok(()));
    assert_eq!(host.state().hub, HubPhase::Ready);
    assert_eq!(host.endpoint(), Some(endpoint));
}

#[test]
fn nothing_uses_a_hub_before_its_preparation_is_done() {
    let scene = Scene::new(&["serve"]);
    let (asked, preparations) = mpsc::channel();
    let gate = Arc::new(Semaphore::new(0));
    let closed = gate.clone();
    let host = scene.host(Box::new(move |endpoint, _| {
        asked.send(endpoint).unwrap();
        let gate = closed.clone();
        Box::pin(async move { gate.acquire().await.map(drop).map_err(|_| "DYTEST_GATE") })
    }));
    host.start(Mode::Hub).unwrap();
    let unused = || {
        let endpoint = preparations.recv_timeout(PATIENCE).unwrap();
        assert_eq!(host.state().hub, HubPhase::Opening);
        assert_eq!(HubLink::state(&host), HubState::Opening);
        assert_eq!(host.endpoint(), None);
        assert_eq!(host.scheduled_summary(), Err(HUB_UNAVAILABLE));
        assert_eq!(host.pause_sync(true), Err(HUB_UNAVAILABLE));
        endpoint
    };
    unused();
    assert!(!host.is_free());
    host.restart().unwrap();
    assert_eq!(host.state().hub, HubPhase::Waiting);
    let endpoint = unused();
    assert_eq!(scene.count("drained"), 1);
    gate.add_permits(1);
    assert_eq!(ready(&host), endpoint);
    assert_eq!(HubLink::state(&host), HubState::Running);

    assert_eq!(host.start(Mode::Hub), Err(HUB_ALREADY_STARTED));
    assert_eq!(host.start(Mode::Connect), Err(HUB_MODE_FIXED));
    host.leave().unwrap();
    assert_eq!(host.endpoint(), None);
    assert_eq!(host.state().mode, None);
    scene.wait_for("drained", 2);
    host.start(Mode::Connect).unwrap();
    assert_eq!(HubLink::state(&host), HubState::Elsewhere);
    assert_eq!(scene.count("started"), 2);
}

#[test]
fn a_hub_that_could_not_be_prepared_ends_and_can_start_again() {
    let scene = Scene::new(&["serve"]);
    let attempts = AtomicU32::new(0);
    let host = scene.host(Box::new(move |_, _| {
        let attempt = attempts.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            match attempt {
                0 => Err("DYTEST_REFUSED"),
                1 => panic!("DYTEST broken preparation"),
                _ => Ok(()),
            }
        })
    }));
    host.start(Mode::Hub).unwrap();
    for (run, code) in [(1, "DYTEST_REFUSED"), (2, HUB_PREPARATION_FAILED)] {
        failed(&host, code);
        assert_eq!(host.endpoint(), None);
        scene.wait_for("drained", run);
        failed(&host, code);
        host.retry().unwrap();
    }
    ready(&host);
    host.retry().unwrap();
    assert_eq!(host.state().hub, HubPhase::Ready, "it runs and goes on");
    assert_eq!(scene.count("started"), 3);
}

#[test]
fn every_way_out_at_once_drains_the_hub_once_and_nothing_starts_after_it() {
    let scene = Scene::new(&["serve"]);
    let host = Arc::new(scene.host(accept()));
    host.start(Mode::Hub).unwrap();
    ready(&host);
    let ending = Arc::new(Ending::new(host.clone(), power().0));
    let ends = [(); 3].map(|()| {
        let ending = ending.clone();
        thread::spawn(move || ending.run(PATIENCE))
    });
    for end in ends {
        assert_eq!(end.join().unwrap(), Ok(()));
    }
    assert_eq!(host.state().hub, HubPhase::Off);
    assert_eq!(HubLink::state(&*host), HubState::Stopped);
    assert_eq!(host.start(Mode::Connect), Err(HUB_ENDING));
    assert_eq!(host.restart(), Err(HUB_ENDING));
    assert_eq!(host.leave(), Err(HUB_ENDING));
    assert_eq!(host.resumed(), Err(HUB_UNAVAILABLE));
    assert_eq!(host.pause_sync(true), Err(HUB_UNAVAILABLE));
    assert_eq!(host.stop(DRAIN), Ok(()));
    for event in ["started", "shutdown", "drained"] {
        assert_eq!(scene.count(event), 1, "{event}");
    }
}

#[test]
fn the_end_of_the_app_shortens_the_stop_of_a_restart() {
    let scene = Scene::new(&["ignore-stop"]);
    let host = scene.host(accept());
    host.start(Mode::Hub).unwrap();
    ready(&host);
    host.restart().unwrap();
    scene.wait_for("shutdown", 1);
    let asked = Instant::now();
    assert_eq!(host.stop(Duration::ZERO), Ok(()));
    assert!(asked.elapsed() < DRAIN / 2);
    assert_eq!(scene.count("started"), 1);
}

#[test]
fn an_app_that_ends_before_its_keys_are_open_starts_no_hub() {
    let scene = Scene::new(&["serve"]);
    let (unlock, locked) = mpsc::channel();
    let (locked, records) = (Mutex::new(locked), scene.records.clone());
    let mut parts = scene.parts();
    parts.store = Box::new(move || {
        locked.lock().unwrap().recv().unwrap();
        records.open(PROFILE).map(DeviceStore::from)
    });
    let host = HubHost::new(parts, Box::new(material), accept()).unwrap();
    host.start(Mode::Hub).unwrap();
    assert_eq!(host.state().hub, HubPhase::Starting);
    assert_eq!(host.start(Mode::Connect), Err(HUB_MODE_FIXED));
    assert_eq!(host.leave(), Err(HUB_MODE_FIXED));
    assert_eq!(host.restart(), Ok(()), "that start is still to come");
    assert_eq!(host.device(), Device::None);
    assert!(!host.is_free());
    assert_eq!(host.stop(DRAIN), Ok(()));
    unlock.send(()).unwrap();
    until("the keys", || !host.0.inner().opening);
    assert!(host.client().is_none());
    drop(host);
    assert_eq!(scene.count("started"), 0);
}

#[test]
fn a_profile_whose_keys_cannot_be_opened_says_why_and_can_try_again() {
    let scene = Scene::new(&["serve"]);
    let broken = Arc::new(Mutex::new(Some(StoreError::Unavailable)));
    let (still, records) = (broken.clone(), scene.records.clone());
    let mut parts = scene.parts();
    parts.store = Box::new(move || match *still.lock().unwrap() {
        Some(error) => Err(error),
        None => records.open(PROFILE).map(DeviceStore::from),
    });
    parts.launch = Box::new(|| Err("DYTEST_NO_HUB"));
    let host = HubHost::new(parts, Box::new(material), accept()).unwrap();
    host.start(Mode::Hub).unwrap();
    failed(&host, "STORE_UNAVAILABLE");
    assert_eq!(host.device(), Device::Locked);
    assert!(!host.is_free());
    assert_eq!(host.refusal(), Some(StoreError::Unavailable));
    assert!(host.client().is_none());
    broken.lock().unwrap().take();
    host.retry().unwrap();
    failed(&host, "DYTEST_NO_HUB");
    assert_eq!((host.device(), host.refusal()), (Device::None, None));
    assert!(host.is_free());
    host.start(Mode::Connect).unwrap();
    reached(&host, &HubPhase::Off);
    assert_eq!(host.state().mode, Some(Mode::Connect));
}

#[test]
fn every_failure_has_a_fixed_code() {
    let scene = Scene::new(&["serve"]);
    for (why, code) in [
        (Some("DYTEST_KEY_LOCKED"), "DYTEST_KEY_LOCKED"),
        (None, HUB_KEY_UNAVAILABLE),
    ] {
        let mut parts = scene.parts();
        parts.refusal = Box::new(move || why);
        let no_key = || Err(StartMaterialUnavailable);
        let host = HubHost::new(parts, Box::new(no_key), accept()).unwrap();
        host.start(Mode::Hub).unwrap();
        failed(&host, code);
    }
    let host = scene.host(accept());
    let longest = "A".repeat(MAX_CODE_BYTES);
    let ended = |code: Option<&str>| {
        let code = code.map(str::to_owned);
        host.0.failure_code(HubFailure::TooManyRestarts { code })
    };
    for code in ["DYTEST_CODE_2", &longest] {
        assert_eq!(ended(Some(code)), code);
    }
    assert_eq!(ended(Some("STORE_UNAVAILABLE")), "HUB_STORE_UNAVAILABLE");
    for code in [
        "",
        "_DYTEST",
        "2_DYTEST",
        "DYTEST CODE",
        "dytest",
        &format!("{longest}A"),
        &format!("STORE_{}", &longest[6..]),
    ] {
        assert_eq!(ended(Some(code)), HUB_ENDED_TOO_OFTEN);
    }
    assert_eq!(ended(None), HUB_ENDED_TOO_OFTEN);
    for (failure, code) in [
        (HubFailure::Cleanup, HUB_STOP_UNCONFIRMED),
        (HubFailure::RecoveryCode, "RECOVERY_CODE_REFUSED"),
    ] {
        assert_eq!(host.0.failure_code(failure), code);
    }
    assert_eq!(scene.count("started"), 0);
}

#[test]
fn two_profiles_run_their_hubs_side_by_side() {
    let scenes = [(); 2].map(|()| Scene::new(&["serve"]));
    let hosts = [&scenes[0], &scenes[1]].map(|scene| scene.host(accept()));
    for host in &hosts {
        host.start(Mode::Hub).unwrap();
    }
    let [first, second] = [&hosts[0], &hosts[1]].map(ready);
    assert_ne!((first.port, first.hid), (second.port, second.hid));
    assert_eq!(hosts[0].stop(PATIENCE), Ok(()));
    assert_eq!(scenes[0].count("drained"), 1);
    assert_eq!(scenes[1].count("shutdown"), 0);
    assert_eq!(ready(&hosts[1]), second);
    assert_eq!(hosts[1].stop(PATIENCE), Ok(()));
}

#[test]
fn a_paired_computer_finds_its_hub_whatever_was_chosen() {
    let answers = || json!(vec![status(DEVICE, 3); 8]);
    let scene = Scene::new(&[]);
    let _own = scene.own_hub(answers());
    let host = scene.host(accept());
    host.start(Mode::Connect).unwrap();
    ready(&host);
    assert_eq!(host.state().mode, Some(Mode::Hub));
    assert_eq!(host.start(Mode::Connect), Err(HUB_MODE_FIXED));

    let scene = Scene::new(&["serve"]);
    let key = HubKey::new();
    let pairs = paired(&scene.records, PROFILE, &key, answers());
    let _elsewhere = async_runtime::block_on(pairs);
    let host = scene.host(accept());
    host.start(Mode::Hub).unwrap();
    shown(&host, Device::Confirmed);
    let state = host.state();
    assert_eq!(
        (state.mode, state.hub),
        (Some(Mode::Connect), HubPhase::Off)
    );
    assert_eq!(scene.count("started"), 0);
}

#[test]
fn the_tray_and_quit_ask_the_hub_that_runs_here() {
    let scene = Scene::new(&[]);
    let list = answer('a', &[item(0)], 1, 0).to_string();
    let hub = scene.own_hub(json!([
        status(DEVICE, 3),
        { "text": list },
        { "text": r#"{"paused":true}"# },
        { "silent": true },
    ]));
    let host = scene.host(accept());
    host.start(Mode::Hub).unwrap();
    assert_eq!(hub.address, format!("127.0.0.1:{}", ready(&host).port));
    assert_eq!(host.device(), Device::Confirmed);
    assert_eq!(host.scheduled_summary(), Ok(list.into_bytes()));
    assert_eq!(host.pause_sync(true), Ok(()));
    assert_eq!(host.scheduled_summary(), Err("HUB_TIMED_OUT"));
    for (path, body) in [
        ("status", ""),
        ("scheduling/outbox", ""),
        ("sync/pause", r#"{"paused":true}"#),
        ("scheduling/outbox", ""),
    ] {
        let request = hub.event("request");
        assert_eq!(request["path"], format!("/device/v1/{path}"));
        assert_eq!(request["body"], body);
    }
    assert_eq!(host.leave(), Err(HUB_MODE_FIXED), "still paired");
    assert_eq!(host.stop(PATIENCE), Ok(()));
    assert_eq!(host.scheduled_summary(), Err(HUB_UNAVAILABLE));
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (4, 0));
}

/// The hub gives a device that isn't confirmed no capabilities, and any other answer is refused.
fn unconfirmed() -> Value {
    let mut answer = status(DEVICE, 3);
    let text = answer["text"].as_str().unwrap();
    answer["text"] = text
        .replace(r#""confirmed":true"#, r#""confirmed":false"#)
        .replace(r#"["read","approve"]"#, "[]")
        .into();
    answer
}

fn forbidden() -> Value {
    json!({ "status": 403, "text": r#"{"code":"FORBIDDEN"}"# })
}

/// The hub confirmed this device, and `host` is told so.
fn confirmed(host: &HubHost) -> Arc<HubClient> {
    host.start(Mode::Connect).unwrap();
    until("the first answer", || {
        host.client()
            .is_some_and(|client| client.trust().device() == Some(DeviceReport::Confirmed))
    });
    host.client().unwrap()
}

#[test]
fn the_own_hub_counts_as_waiting_for_its_owner_until_it_has_answered() {
    let scene = Scene::new(&[]);
    let hub = scene.own_hub(json!([{ "drop": true }, { "silent": true }]));
    let host = scene.host(accept());
    host.start(Mode::Hub).unwrap();
    ready(&host);
    for question in ["during the preparation", "soon after"] {
        assert_eq!(host.device(), Device::Unconfirmed, "{question}");
        let request = hub.event("request");
        assert_eq!(request["path"], "/device/v1/status", "{question}");
    }
    assert_eq!(host.device(), Device::Unconfirmed);
}

#[test]
fn a_device_goes_on_asking_its_hub_and_learns_of_its_removal() {
    let scene = Scene::new(&[]);
    let lost = json!({ "drop": true });
    let confirmed = status(DEVICE, 3);
    let script = json!([lost, unconfirmed(), unconfirmed(), confirmed, forbidden()]);
    let key = HubKey::new();
    let pairs = paired(&scene.records, PROFILE, &key, script);
    let (hub, _) = async_runtime::block_on(pairs);
    let mut parts = scene.parts();
    parts.ask_again = Duration::from_millis(50);
    let host = HubHost::new(parts, Box::new(material), accept()).unwrap();
    host.start(Mode::Connect).unwrap();
    for _ in 0..4 {
        hub.event("request");
    }
    shown(&host, Device::Changed);
}

#[test]
fn a_refusal_makes_the_app_ask_at_once_whether_its_hub_still_knows_it() {
    let scene = Scene::new(&[]);
    let known = status(DEVICE, 3);
    let script = json!([known, forbidden(), known, forbidden(), forbidden()]);
    let key = HubKey::new();
    let pairs = paired(&scene.records, PROFILE, &key, script);
    let (hub, _) = async_runtime::block_on(pairs);
    let host = scene.host(accept());
    let client = confirmed(&host);
    let request = DeviceRequest::new("scheduling-outbox", None, None).unwrap();
    let refused = async_runtime::block_on(client.request(&request)).map(drop);
    assert_eq!(refused.unwrap_err().code(), "FORBIDDEN");
    for path in ["status", "scheduling/outbox", "status"] {
        assert_eq!(hub.event("request")["path"], format!("/device/v1/{path}"));
    }
    assert_eq!(host.device(), Device::Confirmed, "it may do less, no more");

    let refused = async_runtime::block_on(client.events(None)).map(drop);
    assert_eq!(refused.unwrap_err().code(), "HUB_EVENTS_REFUSED");
    shown(&host, Device::Changed);
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (5, 0));
}

#[test]
fn a_hub_that_was_set_up_again_is_noticed_with_the_next_request() {
    let scene = Scene::new(&[]);
    let (key, successor) = (HubKey::new(), HubKey::new());
    let pairs = paired(&scene.records, PROFILE, &key, json!([status(DEVICE, 3)]));
    let (hub, certificate) = async_runtime::block_on(pairs);
    let port = hub.address.parse::<SocketAddr>().unwrap().port();
    let host = scene.host(accept());
    let client = confirmed(&host);
    hub.stop();
    let successor = successor.serve_on(port, certificate, json!([]));
    let request = DeviceRequest::new("scheduling-outbox", None, None).unwrap();
    let refused = async_runtime::block_on(client.request(&request)).map(drop);
    assert_eq!(refused.unwrap_err().code(), "HUB_IDENTITY_MISMATCH");
    shown(&host, Device::Changed);
    assert_eq!(successor.stop().requests, 0);
}

#[test]
fn a_hub_on_another_computer_says_how_it_knows_this_device() {
    let scene = Scene::new(&["serve"]);
    let script = json!([
        unconfirmed(),
        status(DEVICE, 3),
        forbidden(),
        status(DEVICE, 3)
    ]);
    let key = HubKey::new();
    let pairs = paired(&scene.records, PROFILE, &key, script);
    let (hub, _) = async_runtime::block_on(pairs);

    let host = scene.host(accept());
    host.start(Mode::Connect).unwrap();
    shown(&host, Device::Unconfirmed);
    let HostState {
        mode,
        hub: phase,
        standing,
    } = host.state();
    assert_eq!((mode, phase), (Some(Mode::Connect), HubPhase::Off));
    assert!(matches!(standing, HubStanding::Paired(_)));
    assert_eq!(HubLink::state(&host), HubState::Elsewhere);
    assert_eq!(host.scheduled_summary(), Err(HUB_UNAVAILABLE));

    let client = host.client().unwrap();
    for device in [Device::Confirmed, Device::Changed] {
        let known = async_runtime::block_on(client.status()).is_ok();
        assert_eq!(known, device == Device::Confirmed);
        shown(&host, device);
    }
    scene.records.fail_reads(true).unwrap();
    assert!(async_runtime::block_on(client.trust().reload()).is_err());
    shown(&host, Device::Locked);
    scene.records.fail_reads(false).unwrap();
    host.retry().unwrap();
    shown(&host, Device::Confirmed);
    for _ in 0..4 {
        hub.event("request");
    }

    assert_eq!(host.leave(), Err(HUB_MODE_FIXED));
    assert!(!host.is_free());
    async_runtime::block_on(client.trust().forget()).unwrap();
    shown(&host, Device::None);
    assert!(host.is_free());
    host.leave().unwrap();
    assert_eq!(host.state().mode, None);
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (4, 0));
    assert_eq!(scene.count("started"), 0);
}
