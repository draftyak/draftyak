//! First starts of the real hub in `hub-runtime/`, where `scripts/stage-hub.ts` puts it for a debug
//! build.

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc,
    },
    thread,
    time::Instant,
};

use draftyak_native_profile_resource::NativeProfileOwner;
use draftyak_protocol::jcs;
use draftyak_transport::{
    device_events::{DeviceEvent, ResetReason},
    device_request::PRODUCT_ROUTES,
    key_store::StoreError,
    sidecar::{SidecarError, random_bootstrap_secret},
};
use zeroize::Zeroizing;

use super::*;
use crate::{
    device_store::DeviceStore,
    hub_child::HubLaunch,
    master_key::{HubStartMaterial, LastRefusal},
    restore::{Parts, Restores},
    sidecar::{HubStatus, HubSupervisor, Policy, StopOutcome},
};

const KEY: &str = "dytest-master-key";
const SETTINGS: &str =
    r#"{"workingHours":{"days":["mon"],"end":"17:00","start":"09:00"},"zone":"America/Chicago"}"#;

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

/// The app's own limits, except that a busy machine may take its time.
fn patient() -> Policy {
    Policy {
        start_within: PATIENCE,
        end_within: PATIENCE,
        ..Policy::default()
    }
}

pub(crate) fn resources() -> PathBuf {
    let program = env::current_exe().expect("find this test program");
    let folder = program.ancestors().nth(2).expect("the build folder");
    folder.to_owned()
}

fn restores(data: &Path, records: &TestStore) -> Arc<Restores> {
    let (data, records, devices) = (data.to_owned(), records.clone(), records.clone());
    Arc::new(Restores::new(Parts {
        folder: Box::new(move || Some(data.clone())),
        keys: Box::new(move || {
            let store = records.open_master_key(KEY).map_err(StoreError::code)?;
            Ok(Box::new(store))
        }),
        unpair: Box::new(move || {
            let store = devices.open(PROFILE).map(DeviceStore::from);
            store
                .and_then(|store| store.forget_own_hub())
                .map_err(StoreError::code)
        }),
        launch: Box::new(|data| {
            HubLaunch::bundled(&resources(), data, env::vars_os()).map_err(|_| "DYTEST_NO_HUB")
        }),
        secret: Box::new(|| random_bootstrap_secret().map_err(SidecarError::code)),
        policy: patient(),
    }))
}

/// A profile that this process holds, with a credential store of its own.
pub(crate) struct Profile {
    root: PathBuf,
    owner: NativeProfileOwner,
    records: TestStore,
    pub(crate) restores: Arc<Restores>,
}
impl Profile {
    pub(crate) fn new() -> Self {
        let base = match env::var_os("LOCALAPPDATA").filter(|_| cfg!(windows)) {
            Some(local) => PathBuf::from(local),
            None => env::home_dir().expect("home folder of the user"),
        };
        let base = fs::canonicalize(base).expect("resolve the base folder");
        let base = base.to_str().expect("a Unicode base folder");
        let root = Path::new(base.strip_prefix(r"\\?\").unwrap_or(base)).join(format!(
            "DYTEST-pair-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let owner = NativeProfileOwner::acquire(&root.join("draftyak"), "com.draftyak.client");
        let records = TestStore::new();
        Self {
            owner: owner.expect("hold the profile"),
            restores: restores(&root.join("draftyak"), &records),
            root,
            records,
        }
    }
    pub(crate) async fn launch(&self) -> App {
        App::launch(&self.records, PROFILE).await
    }
    pub(crate) fn data(&self) -> PathBuf {
        self.root.join("draftyak")
    }
    pub(crate) fn start(&self, app: &App) -> Running {
        self.start_with(app, None)
    }
    /// A new hub takes the recovery code that its first start brings.
    pub(crate) fn start_with(&self, app: &App, code: Option<[u8; 20]>) -> Running {
        let data = self.data();
        let launch = HubLaunch::bundled(&resources(), &data, env::vars_os());
        let (records, restores) = (self.records.clone(), self.restores.clone());
        let material = HubStartMaterial::new(
            move || Some(data.clone()),
            move || records.open_master_key(KEY),
            Box::new(move |_| Ok(code.map(Zeroizing::new))),
            app.secret.clone(),
        )
        .settling(move || restores.settle());
        let last = material.last_refusal();
        let (changed, statuses) = mpsc::channel();
        let supervisor = HubSupervisor::start(
            launch.expect("the staged hub"),
            material,
            patient(),
            move |status| {
                let _ = changed.send(status);
            },
            |_| {},
        );
        Running {
            supervisor: supervisor.expect("start the supervisor"),
            statuses,
            last,
        }
    }
    fn record(&self, name: &str) -> Option<Vec<u8>> {
        let record = self.records.record(name).unwrap();
        record.map(|bytes| bytes.to_vec())
    }
    /// Takes the end of the pairing back, as if the app had crashed right before it.
    fn lose_completion(&self) {
        let mut record: Value = serde_json::from_slice(&self.record(PROFILE).unwrap()).unwrap();
        record["v"] = json!(1);
        record.as_object_mut().unwrap().remove("pairing").unwrap();
        let text = jcs::canonicalize(&record).unwrap();
        self.records
            .replace_record(PROFILE, text.as_bytes())
            .unwrap();
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = self.owner.dispose();
        let deadline = Instant::now() + PATIENCE;
        // Windows removes a folder only once the last handle in it is closed.
        while fs::remove_dir_all(&self.root).is_err() && Instant::now() < deadline {
            thread::sleep(SOON);
        }
    }
}

pub(crate) struct Running {
    supervisor: HubSupervisor,
    statuses: mpsc::Receiver<HubStatus>,
    last: LastRefusal,
}
impl Running {
    fn next(&self) -> HubStatus {
        let status = self.statuses.recv_timeout(PATIENCE);
        status.expect("the status changes")
    }
    pub(crate) fn ready(&self) -> HubEndpoint {
        assert_eq!(self.next(), HubStatus::Starting);
        assert_eq!(self.next(), HubStatus::Opening);
        match self.next() {
            HubStatus::Ready(endpoint) => endpoint,
            other => panic!("the hub should be ready: {other:?} {:?}", self.last),
        }
    }
    pub(crate) fn quit(self) {
        assert_eq!(self.supervisor.stop(PATIENCE), StopOutcome::Drained);
    }
}

/// What the hub itself says about the paired device.
pub(crate) async fn status(app: &App, hub: HubEndpoint) -> DeviceStatus {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, hub.port));
    app.client.set_local_address(Some(address)).unwrap();
    app.client.status().await.unwrap()
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn the_first_start_ends_paired_and_a_restart_keeps_device_hub_and_key() {
    let profile = Profile::new();
    let app = profile.launch().await;
    let running = profile.start(&app);
    let hub = running.ready();
    app.ready(hub).await.unwrap();
    let (device, key) = (app.device(), profile.record(KEY));
    assert_eq!(key.as_ref().map(Vec::len), Some(32));
    let known = status(&app, hub).await;
    assert_eq!(known.device_id, device.0);
    assert!(!known.confirmed && known.capabilities.is_empty());
    running.quit();

    // The hub restarts under the same app, and then under the next one.
    for app in [app, profile.launch().await] {
        let running = profile.start(&app);
        let again = running.ready();
        assert_eq!(again.hid, hub.hid);
        app.ready(again).await.unwrap();
        assert!(app.device() == device);
        assert_eq!(status(&app, again).await, known);
        running.quit();
    }
    assert!(profile.record(KEY) == key, "the key changed");
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn a_crash_right_after_the_claim_or_the_reveal_leaves_one_device() {
    let profile = Profile::new();
    let app = profile.launch().await;
    let running = profile.start(&app);
    let hub = running.ready();
    let keys = app.client.trust().begin_pairing(hub.hid).await.unwrap();
    let window = derive_window_secrets(app.secret.bytes()).unwrap();
    let payload = Payload::for_sidecar(&hub.hid, hub.port, &window, 0).unwrap();
    let attempt = PairingAttempt::connect(&keys, &payload, 0, DEVICE_NAME, 0).await;
    drop(attempt.unwrap().claim().await.unwrap());
    running.quit();

    let app = profile.launch().await;
    let running = profile.start(&app);
    app.ready(running.ready()).await.unwrap();
    let device = app.device();
    running.quit();

    profile.lose_completion();
    let app = profile.launch().await;
    assert!(app.is_unpaired());
    let running = profile.start(&app);
    app.ready(running.ready()).await.unwrap();
    assert!(app.device() == device);
    running.quit();
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn a_hub_with_an_owner_runs_on_without_a_computer_that_lost_its_device() {
    let profile = Profile::new();
    let app = profile.launch().await;
    let running = profile.start(&app);
    let hub = running.ready();
    app.ready(hub).await.unwrap();
    assert!(!status(&app, hub).await.confirmed);
    let pin = DeviceRequest::new("bootstrap", None, Some(br#"{"pin":"602214"}"#));
    app.client.request(&pin.unwrap()).await.unwrap();
    let known = status(&app, hub).await;
    assert!(known.confirmed);
    running.quit();

    // From here on the first app stands for another device of the owner.
    profile.records.remove_record(PROFILE).unwrap();
    let other = app;
    for _ in 0..2 {
        let app = profile.launch().await;
        let running = profile.start(&app);
        let hub = running.ready();
        assert_eq!(app.ready(hub).await, Ok(()));
        assert!(app.is_unpaired());
        assert_eq!(status(&other, hub).await, known);
        running.quit();
    }
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn a_hub_without_its_key_stays_off_until_the_key_is_back() {
    let profile = Profile::new();
    let app = profile.launch().await;
    let running = profile.start(&app);
    let hub = running.ready();
    running.quit();
    let key = profile.record(KEY).unwrap();

    profile.records.remove_record(KEY).unwrap();
    let running = profile.start(&app);
    assert_eq!(running.next(), HubStatus::Starting);
    assert!(matches!(running.next(), HubStatus::Failed(_)));
    assert_eq!(running.last.code(), Some("HUB_MASTER_KEY_MISSING"));
    assert_eq!(profile.record(KEY), None);
    drop(running);

    profile.records.replace_record(KEY, &key).unwrap();
    let running = profile.start(&app);
    assert_eq!(running.ready().hid, hub.hid);
    assert_eq!(running.last.code(), None);
    running.quit();
}

/// A request that the contract admits, about a draft, a message or a device that no new hub has.
fn body_of(operation: &str) -> Option<&'static [u8]> {
    let text = match operation {
        "discardDraft" => r#"{"expectedRev":1}"#,
        "narrowDeviceCapabilities" => r#"{"capabilities":["read"]}"#,
        "putOwnerSettings" => SETTINGS,
        "requestDraftSend" => r#"{"expectedRev":1,"schedule":{"kind":"now"}}"#,
        "saveDraftRevision" => {
            r#"{"content":{"attachments":[],"bcc":[],"body":"DYTEST","cc":[],"channel":"email","subject":"DYTEST","to":["dytest-recipient@example.invalid"]},"expectedRev":1}"#
        }
        "startReplyDraft" => r#"{"mode":"reply"}"#,
        _ => return None,
    };
    Some(text.as_bytes())
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn the_hub_understands_each_call_of_the_page_and_an_open_stream_never_holds_it_up() {
    let profile = Profile::new();
    let app = profile.launch().await;
    let running = profile.start(&app);
    let hub = running.ready();
    app.ready(hub).await.unwrap();
    assert!(!status(&app, hub).await.confirmed);
    let pin = DeviceRequest::new("bootstrap", None, Some(br#"{"pin":"602214"}"#));
    app.client.request(&pin.unwrap()).await.unwrap();

    let (mut answered, mut refused) = (Vec::new(), Vec::new());
    for route in PRODUCT_ROUTES {
        let needed = |at: usize| {
            let parameter = route.parameters.get(at);
            parameter.is_some_and(|it| it.required).then_some(DEVICE)
        };
        let request =
            DeviceRequest::product(route.id, needed(0), needed(1), body_of(route.id)).unwrap();
        match app.client.request(&request).await {
            Ok(_) => answered.push(route.id),
            Err(error) if error.code() == "NOT_FOUND" => {}
            Err(error) => refused.push((route.id, error.code())),
        }
    }
    // Only a signed release brings plugins, and this hub is not one.
    assert_eq!(refused, [("listPlugins", "UNAVAILABLE")]);
    for name in ["pageAccounts", "putOwnerSettings"] {
        assert!(answered.contains(&name), "{name}: {answered:?}");
    }
    let kept = DeviceRequest::product("getOwnerSettings", None, None, None);
    let kept = app.client.request(&kept.unwrap()).await.unwrap();
    assert_eq!(kept.body(), SETTINGS.as_bytes());

    let mut events = app.client.events(None).await.unwrap();
    let Some(DeviceEvent::Ready { cursor }) = events.next().await.unwrap() else {
        panic!("the stream begins with its cursor");
    };
    running.quit();
    assert!(matches!(events.next().await, Ok(None) | Err(_)));

    let running = profile.start(&app);
    let hub = running.ready();
    app.ready(hub).await.unwrap();
    assert!(status(&app, hub).await.confirmed);
    // Each start of the hub has cursors of its own. An older one makes the page read all again.
    let mut events = app.client.events(Some(&cursor)).await.unwrap();
    let reason = ResetReason::ResyncRequired;
    assert_eq!(
        events.next().await.unwrap(),
        Some(DeviceEvent::Reset { reason })
    );
    let mut events = app.client.events(None).await.unwrap();
    let first = events.next().await.unwrap();
    assert!(
        matches!(first, Some(DeviceEvent::Ready { .. })),
        "{first:?}"
    );
    running.quit();
}
