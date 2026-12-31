//! Restores with a real process in the hub's place, a synthetic hub that takes the PIN and a
//! credential store in memory.

use std::{
    env, fs,
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
    time::Instant,
};

use draftyak_transport::key_store::{HubPairing, StoreError, testing::TestStore};
use serde_json::{Value, json};

use super::*;
use crate::{
    approval::secret::is_asked_for,
    autostart::tests::Folder,
    device_store::DeviceStore,
    hub_child::HubLaunch,
    onboarding::fixture::{
        CODES, Scene, VECTOR, again, closed, followed, press, refusal, shown, standing, vector_code,
    },
    restore::Parts,
    shell::Mode,
    sidecar::Policy,
    transport_adapter::{
        HubClient,
        tests::{DEVICE, PROFILE, opened},
    },
};

const NEW_PIN: &str = "271828";
const MASTER: &str = "dytest-master";
const PATIENCE: Duration = Duration::from_secs(60);

type Answers = Arc<Mutex<Vec<Result<Option<PathBuf>, &'static str>>>>;

/// A computer without a hub. Beside it lies a backup, and a stand-in for the hub does what `plan`
/// says.
pub(in crate::onboarding) struct Computer {
    pub scene: Scene,
    pub keys: TestStore,
    pub restores: Arc<Restores>,
    /// The forms that came up without a window of the restore.
    told: Arc<Mutex<Vec<Value>>>,
    outside: Folder,
}

impl Computer {
    pub fn new(plan: &Value) -> Self {
        let scene = Scene::new();
        fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
        scene.codes.remove_record(CODES).unwrap();
        let (outside, keys) = (Folder::new(), TestStore::new());
        let hub = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/restore/hub.mjs");
        fs::copy(hub, outside.join("hub.mjs")).unwrap();
        fs::write(outside.join("plan.json"), plan.to_string()).unwrap();
        fs::write(outside.join("b.dyb"), backup()).unwrap();
        let (folder, store, entry) = (scene.folder.join(""), keys.clone(), outside.join("hub.mjs"));
        let devices = scene.devices.clone();
        let restores = Restores::new(Parts {
            folder: Box::new(move || Some(folder.clone())),
            keys: Box::new(move || {
                let opened = store.open_master_key(MASTER).map_err(StoreError::code)?;
                Ok(Box::new(opened))
            }),
            unpair: Box::new(move || {
                let opened = devices.open(PROFILE).map(DeviceStore::from);
                opened
                    .and_then(|store| store.forget_own_hub())
                    .map_err(StoreError::code)
            }),
            launch: Box::new(move |data| {
                HubLaunch::new(&node(), &entry, data, env::vars_os()).map_err(|_| "DYTEST_LAUNCH")
            }),
            secret: Box::new(|| Ok(Zeroizing::new([0x3c; 16]))),
            policy: Policy::default(),
        });
        Self {
            scene,
            keys,
            restores: Arc::new(restores),
            told: Arc::default(),
            outside,
        }
    }

    /// What a crash leaves of a restore that hadn't finished.
    pub fn broke_off(&self) {
        fs::create_dir(self.scene.folder.join("restoring-hub")).unwrap();
        self.keys.replace_record(MASTER, &[0x52; 32]).unwrap();
    }

    pub fn has_leftovers(&self) -> bool {
        let folder = self.scene.folder.join("restoring-hub");
        folder.exists() || self.keys.record(MASTER).unwrap().is_some()
    }

    /// What a restore leaves behind right before the hub gets its PIN.
    pub fn came_back(&self) {
        fs::write(self.scene.folder.join("draftyak.db"), "").unwrap();
        fs::create_dir(self.scene.folder.join("restored-hub")).unwrap();
        assert!(self.restores.waits_for_pin());
    }

    pub fn tools(&self, host: Arc<dyn Host>, answers: &Answers) -> Tools {
        let (settles, answers) = (self.restores.clone(), answers.clone());
        let told = self.told.clone();
        Tools {
            restores: self.restores.clone(),
            recovery: self.scene.keeper(),
            host,
            choose: Arc::new(move || {
                let answer = answers.lock().unwrap().remove(0);
                Box::pin(async move { answer })
            }),
            // As a start of the hub does it.
            start: Arc::new(move || settles.settle()),
            open: Arc::new(Box::new(move |panel| {
                told.lock().unwrap().push(shown(&*panel));
                Ok(())
            })),
        }
    }

    fn file(&self) -> Result<Option<PathBuf>, &'static str> {
        Ok(Some(self.outside.join("b.dyb")))
    }

    fn is_untouched(&self) -> bool {
        let empty = fs::read_dir(self.scene.folder.join("")).unwrap().count() == 0;
        empty && self.keys.record(MASTER).unwrap().is_none() && !self.restores.is_running()
    }
}

fn backup() -> Vec<u8> {
    let vector: Value = serde_json::from_str(VECTOR).unwrap();
    let header = vector["backupHeaderHex"].as_str().unwrap();
    let mut bytes: Vec<_> = (0..header.len() / 2)
        .map(|at| u8::from_str_radix(&header[2 * at..][..2], 16).unwrap())
        .collect();
    bytes.resize(bytes.len() + 4096, 0x2e);
    bytes
}

fn node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    env::split_paths(&env::var_os("PATH").unwrap())
        .map(|folder| folder.join(name))
        .find(|file| file.is_file())
        .expect("Node.js on the search path")
}

/// Stands for the hub's owner in this app.
pub(in crate::onboarding) struct OneHub {
    client: Option<Arc<HubClient>>,
    stage: Mutex<HubStage>,
    free: AtomicBool,
}

impl OneHub {
    pub fn new(client: Option<Arc<HubClient>>, stage: HubStage) -> Arc<Self> {
        Arc::new(Self {
            client,
            stage: Mutex::new(stage),
            free: AtomicBool::new(true),
        })
    }
}

impl Host for OneHub {
    fn client(&self) -> Option<Arc<HubClient>> {
        self.client.clone()
    }
    fn stage(&self) -> HubStage {
        *self.stage.lock().unwrap()
    }
    fn start(&self, _: Mode) -> Result<(), &'static str> {
        Ok(())
    }
    fn restart(&self) -> Result<(), &'static str> {
        Ok(())
    }
    fn is_free(&self) -> bool {
        self.free.load(Ordering::SeqCst)
    }
}

fn code() -> String {
    vector_code().1.join("-")
}

fn panel(computer: &Computer, host: Arc<OneHub>, files: usize) -> RestorePanel {
    let answers = Arc::new(Mutex::new(vec![computer.file(); files]));
    RestorePanel::new(computer.tools(host, &answers))
}

/// Chooses the backup and types all that it takes.
async fn begin(panel: &mut RestorePanel) {
    again(panel.press(press(CHOOSE, &[], &[])).await);
    let code = code();
    again(restore(panel, &code, NEW_PIN, NEW_PIN).await);
    assert_eq!(shown(panel)["title"], "Your hub is coming back");
}

async fn restore(panel: &mut RestorePanel, code: &str, pin: &str, repeated: &str) -> Next {
    let typed = [("code", code), ("pin", pin), ("pin-again", repeated)];
    panel.press(press(RESTORE, &typed, &[])).await
}

async fn until<T>(what: &str, mut look: impl FnMut() -> Option<T>) -> T {
    let by = Instant::now() + PATIENCE;
    loop {
        if let Some(seen) = look() {
            return seen;
        }
        assert!(Instant::now() < by, "never: {what}");
        sleep(Duration::from_millis(20)).await;
    }
}

/// The next change that comes without a press and leaves the state in which the hub starts.
async fn change(panel: &mut RestorePanel) -> Next {
    until("a change", || {
        let next = panel.refresh()?;
        let starts = matches!(
            panel.view,
            View::Working {
                shown: Progress::Starting,
                ..
            }
        );
        // Another panel takes this one's place, whatever this one still shows.
        (!starts || matches!(next, Next::Open(_))).then_some(next)
    })
    .await
}

fn problem(panel: &RestorePanel) -> String {
    let form = shown(panel);
    form["problem"].as_str().unwrap_or_default().to_owned()
}

#[tokio::test]
async fn a_file_a_code_and_a_new_pin_bring_the_hub_back() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    // A first start that never came to anything left a code of its own.
    computer.scene.keep(1, &[0x5a; 20]);
    let (client, hub) = computer
        .scene
        .client(json!([standing(true), standing(true)]))
        .await;
    let answers = Arc::new(Mutex::new(vec![Ok(None), computer.file()]));
    let host = OneHub::new(Some(client), HubStage::Ready);
    let mut panel = RestorePanel::new(computer.tools(host, &answers));

    let mut forms = vec![shown(&panel)];
    assert_eq!(forms[0]["title"], "Bring your hub back");
    assert_eq!(forms[0]["blocks"][1]["tone"], "warning");
    let warning = forms[0]["blocks"][1]["text"].as_str().unwrap();
    assert!(warning.contains("quit it there first"));
    let promise = forms[0]["blocks"][2]["text"].as_str().unwrap();
    assert!(promise.contains("until you approve it here again"));

    again(panel.press(press(CHOOSE, &[], &[])).await);
    assert_eq!(shown(&panel), forms[0], "no file was chosen");
    assert!(!is_asked_for(&panel.form()));
    again(panel.press(press(CHOOSE, &[], &[])).await);
    forms.push(shown(&panel));
    assert_eq!(forms[1]["title"], "Open your backup");
    assert!(is_asked_for(&panel.form()), "no other form ends this one");
    let fields = forms[1]["blocks"].as_array().unwrap()[1..].iter();
    let fields: Vec<_> = fields
        .map(|field| (field["kind"].clone(), field["digits"].clone()))
        .collect();
    assert_eq!(
        fields,
        [
            // Its owner compares it with a note.
            (json!("entry"), Value::Null),
            (json!("secret"), json!(true)),
            (json!("secret"), json!(true)),
        ]
    );

    let code = code();
    again(restore(&mut panel, &code.to_lowercase(), NEW_PIN, NEW_PIN).await);
    forms.push(shown(&panel));
    assert_eq!(forms[2]["waiting"], true);
    let done = followed(change(&mut panel).await);
    forms.push(shown(&*done));
    assert_eq!(forms[3]["title"], "DraftYak is ready");
    let notes = forms[3]["blocks"].as_array().unwrap()[1..].iter();
    let notes: Vec<_> = notes.map(|note| note["text"].clone()).collect();
    assert_eq!(notes, NOTES);
    assert!(computer.told.lock().unwrap().is_empty(), "said twice");

    let request = hub.event("request");
    assert_eq!(request["path"], "/device/v1/bootstrap");
    assert_eq!(request["body"], format!(r#"{{"pin":"{NEW_PIN}"}}"#));
    assert_eq!(hub.stop().requests, 2);
    let vector: Value = serde_json::from_str(VECTOR).unwrap();
    let key = computer.keys.record(MASTER).unwrap().unwrap();
    let key: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(key, vector["masterKeyHex"].as_str().unwrap());
    assert!(computer.scene.folder.join("draftyak.db").is_file());
    assert!(!computer.restores.waits_for_pin() && !computer.restores.is_running());
    assert_eq!(computer.scene.kept(), None);

    let told = json!(forms).to_string();
    for secret in ["b.dyb", "draftyak-autostart", NEW_PIN, &code[..4], &key] {
        assert!(!told.contains(secret), "a form says {secret}");
    }
}

#[tokio::test]
async fn what_can_not_be_right_is_said_before_anything_begins() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    let mut panel = panel(&computer, OneHub::new(None, HubStage::Elsewhere), 1);
    again(panel.press(press(CHOOSE, &[], &[])).await);
    let right = code();
    let other = right.replacen(right.chars().next().unwrap(), "Z", 1);
    for (code, pin, repeated, words) in [
        ("", NEW_PIN, NEW_PIN, "8 groups of 4"),
        (&right[5..], NEW_PIN, NEW_PIN, "8 groups of 4"),
        (&other, NEW_PIN, NEW_PIN, "doesn't open this backup"),
        (&right, "", "", "6 to 64 digits"),
        (&right, "27182", "27182", "6 to 64 digits"),
        (&right, NEW_PIN, "271829", "differ"),
    ] {
        again(restore(&mut panel, code, pin, repeated).await);
        assert!(problem(&panel).contains(words), "{}", problem(&panel));
        assert_eq!(shown(&panel)["title"], "Open your backup");
    }
    assert!(computer.is_untouched());
}

#[tokio::test]
async fn a_hub_that_was_chosen_meanwhile_keeps_its_key_and_its_place() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    let host = OneHub::new(None, HubStage::Elsewhere);
    let mut panel = panel(&computer, host.clone(), 1);
    again(panel.press(press(CHOOSE, &[], &[])).await);
    // It has its key by now. Its files are still to come.
    computer.keys.replace_record(MASTER, &[0x52; 32]).unwrap();
    host.free.store(false, Ordering::SeqCst);
    again(restore(&mut panel, &code(), NEW_PIN, NEW_PIN).await);
    assert_eq!(problem(&panel), TAKEN);
    assert_eq!(shown(&panel)["title"], "Open your backup");
    assert!(!computer.restores.is_running());
    let key = computer.keys.record(MASTER).unwrap().unwrap();
    assert_eq!(key[..], [0x52; 32]);
    let files = fs::read_dir(computer.scene.folder.join("")).unwrap();
    assert_eq!(files.count(), 0);
}

#[tokio::test]
async fn a_file_that_can_be_no_backup_can_be_changed_for_another() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    let junk = computer.outside.join("notes.txt");
    fs::write(&junk, "DYTEST").unwrap();
    let answers = Arc::new(Mutex::new(vec![
        Err("DYTEST_DIALOG"),
        Ok(Some(junk.clone())),
        computer.file(),
        Ok(None),
        Ok(Some(junk)),
    ]));
    let host = OneHub::new(None, HubStage::Elsewhere);
    let mut panel = RestorePanel::new(computer.tools(host, &answers));
    for (title, words) in [
        ("Bring your hub back", "(DYTEST_DIALOG)"),
        ("Bring your hub back", "isn't a DraftYak backup"),
        ("Open your backup", ""),
        ("Open your backup", ""),
        ("Bring your hub back", "isn't a DraftYak backup"),
    ] {
        again(panel.press(press(CHOOSE, &[], &[])).await);
        assert_eq!(shown(&panel)["title"], title);
        assert_eq!(problem(&panel).is_empty(), words.is_empty());
        assert!(problem(&panel).contains(words));
        assert!(!problem(&panel).contains("notes.txt"));
    }
}

#[tokio::test]
async fn the_owner_can_call_it_off_at_every_step() {
    let computer = Computer::new(&json!({ "does": "wait" }));
    let elsewhere = || OneHub::new(None, HubStage::Elsewhere);
    let mut early = panel(&computer, elsewhere(), 1);
    closed(early.press(press(LATER, &[], &[])).await);
    again(early.press(press(CHOOSE, &[], &[])).await);
    closed(early.press(press(LATER, &[], &[])).await);

    let mut stopped = panel(&computer, elsewhere(), 1);
    begin(&mut stopped).await;
    until("the hub at work", || {
        computer.outside.join("waits").exists().then_some(())
    })
    .await;
    // Nothing that the shown form doesn't offer does anything.
    again(stopped.press(press(CHOOSE, &[], &[])).await);
    again(stopped.press(press(STOP, &[], &[])).await);
    let form = shown(&stopped);
    assert_eq!(form["buttons"][0]["enabled"], false);
    assert!(
        form["blocks"][0]["text"]
            .as_str()
            .unwrap()
            .contains("stops")
    );
    again(change(&mut stopped).await);
    assert_eq!(shown(&stopped)["title"], "Open your backup");
    assert!(problem(&stopped).contains("cleared what it had begun"));
    assert!(computer.is_untouched());

    // Another matter took the window, or its owner closed it.
    let mut left = panel(&computer, elsewhere(), 1);
    begin(&mut left).await;
    assert!(computer.restores.is_running());
    left.closed();
    until("the end", || {
        (!computer.restores.is_running()).then_some(())
    })
    .await;
    assert!(computer.is_untouched());
}

#[tokio::test]
async fn a_refusal_leads_back_to_where_its_owner_can_do_something() {
    for (code, title, words) in [
        ("RESTORE_BACKUP_REFUSED", "Bring your hub back", "damaged"),
        ("RESTORE_BACKUP_NEWER", "Bring your hub back", "newer"),
        ("RESTORE_NO_SPACE", "Open your backup", "free space"),
        ("RESTORE_FAILED", "Open your backup", "(RESTORE_FAILED)"),
    ] {
        let computer = Computer::new(&json!({ "does": "refuse", "code": code }));
        let mut panel = panel(&computer, OneHub::new(None, HubStage::Elsewhere), 1);
        begin(&mut panel).await;
        again(change(&mut panel).await);
        assert_eq!(shown(&panel)["title"], title, "{code}");
        assert!(problem(&panel).contains(words), "{}", problem(&panel));
        assert!(computer.is_untouched(), "{code}");
    }
}

#[tokio::test]
async fn a_password_store_that_takes_no_key_brings_its_help_and_then_the_fields_again() {
    for locked in [true, false] {
        let computer = Computer::new(&json!({ "does": "restore" }));
        let mut panel = panel(&computer, OneHub::new(None, HubStage::Elsewhere), 1);
        if locked {
            computer.keys.lock(true).unwrap();
        } else {
            computer.keys.fail_writes(true).unwrap();
        }
        begin(&mut panel).await;
        again(change(&mut panel).await);
        assert_eq!(shown(&panel)["title"], key_store::TITLE);
        assert!(problem(&panel).contains("didn't take the key of your hub"));
        assert!(computer.is_untouched());
        again(panel.press(press(AGAIN, &[], &[])).await);
        assert_eq!(shown(&panel)["title"], "Open your backup");
        assert_eq!(problem(&panel), "");
    }
}

#[tokio::test]
async fn a_window_that_closes_late_stops_nothing() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    let (client, hub) = computer
        .scene
        .client(json!([standing(true), standing(true)]))
        .await;
    let host = OneHub::new(Some(client), HubStage::Starting);
    let mut panel = panel(&computer, host.clone(), 1);
    begin(&mut panel).await;
    until("the start", || panel.refresh()).await;
    let form = shown(&panel);
    assert_eq!(form["buttons"][0]["label"], "Close");
    assert_eq!(form["waiting"], true);
    let words = form["blocks"][0]["text"].as_str().unwrap();
    assert!(words.contains("Leave this window open"));
    assert!(computer.restores.is_running());
    closed(panel.press(press(LATER, &[], &[])).await);
    panel.closed();
    *host.stage.lock().unwrap() = HubStage::Ready;
    until("the end", || {
        (!computer.restores.is_running()).then_some(())
    })
    .await;
    assert_eq!(hub.stop().requests, 2);
    assert!(!computer.restores.waits_for_pin());
    // What isn't as before is said nevertheless.
    let told = computer.told.lock().unwrap();
    assert_eq!(told.len(), 1);
    assert_eq!(told[0]["title"], "DraftYak is ready");
    assert_eq!(told[0]["blocks"][1]["text"], NOTES[0]);
}

#[tokio::test]
async fn notes_that_can_not_be_shown_now_wait_for_the_next_step() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    let (client, hub) = computer
        .scene
        .client(json!([standing(true), standing(true)]))
        .await;
    let answers = Arc::new(Mutex::new(vec![computer.file()]));
    let host = OneHub::new(Some(client), HubStage::Starting);
    let mut tools = computer.tools(host.clone(), &answers);
    tools.open = Arc::new(Box::new(|_| Err("DYTEST_BUSY")));
    let mut panel = RestorePanel::new(tools);
    begin(&mut panel).await;
    until("the start", || panel.refresh()).await;
    closed(panel.press(press(LATER, &[], &[])).await);
    panel.closed();
    *host.stage.lock().unwrap() = HubStage::Ready;
    until("the end", || {
        (!computer.restores.is_running()).then_some(())
    })
    .await;
    assert_eq!(hub.stop().requests, 2);
    assert!(computer.restores.waits_for_pin());
}

#[tokio::test]
async fn a_hub_that_does_not_take_its_pin_yet_asks_for_it_once_more() {
    let computer = Computer::new(&json!({ "does": "restore" }));
    let script = json!([refusal(429, "PIN_LOCKED"), standing(true), standing(true)]);
    let (client, hub) = computer.scene.client(script).await;
    let mut panel = panel(&computer, OneHub::new(Some(client), HubStage::Ready), 1);
    begin(&mut panel).await;
    let mut asks = followed(change(&mut panel).await);
    let form = shown(&*asks);
    assert_eq!(form["title"], "Type the PIN of your hub");
    assert!(form["problem"].as_str().unwrap().contains("15 minutes"));
    assert!(computer.restores.waits_for_pin() && !computer.restores.is_running());
    let typed = [("pin", NEW_PIN)];
    let done = followed(asks.press(press("confirm", &typed, &[])).await);
    assert_eq!(shown(&*done)["title"], "DraftYak is ready");
    assert_eq!(hub.stop().requests, 3);
    assert!(!computer.restores.waits_for_pin());
}

#[tokio::test]
async fn a_hub_that_does_not_start_is_back_nevertheless() {
    let starts = Arc::new(AtomicUsize::new(0));
    for (stage, refused) in [(HubStage::Failed, false), (HubStage::Ready, true)] {
        let computer = Computer::new(&json!({ "does": "restore" }));
        let answers = Arc::new(Mutex::new(vec![computer.file()]));
        let mut tools = computer.tools(OneHub::new(None, stage), &answers);
        let counts = starts.clone();
        tools.start = Arc::new(move || {
            counts.fetch_add(1, Ordering::SeqCst);
            if refused { Err("DYTEST_START") } else { Ok(()) }
        });
        let mut panel = RestorePanel::new(tools);
        begin(&mut panel).await;
        again(change(&mut panel).await);
        assert_eq!(
            shown(&panel)["title"],
            "Your hub is back, but it didn't start"
        );
        assert!(computer.keys.record(MASTER).unwrap().is_some());
        assert!(computer.restores.waits_for_pin() && !computer.restores.is_running());
        closed(panel.press(press(LATER, &[], &[])).await);
    }
    assert_eq!(starts.load(Ordering::SeqCst), 2);
}

/// This computer's keys, for a hub that runs here or at `addresses`.
async fn pair(computer: &Computer, addresses: &[String]) {
    let trust = opened(&computer.scene.devices, PROFILE).await;
    let keys = trust.begin_pairing([7; 32]).await.unwrap();
    let pairing = HubPairing::new(DEVICE, 3, addresses).unwrap();
    trust.complete_pairing(keys, pairing).await.unwrap();
}

#[tokio::test]
async fn keys_for_an_earlier_hub_of_this_computer_go_once_another_one_is_made() {
    let elsewhere = ["192.0.2.7:8443".to_owned()];
    for (plan, addresses, kept) in [
        (json!({ "does": "restore" }), &[][..], false),
        (json!({ "does": "restore" }), &elsewhere[..], true),
        (
            json!({ "does": "refuse", "code": "RESTORE_NO_SPACE" }),
            &[][..],
            true,
        ),
    ] {
        let computer = Computer::new(&plan);
        pair(&computer, addresses).await;
        let mut panel = panel(&computer, OneHub::new(None, HubStage::Failed), 1);
        begin(&mut panel).await;
        again(change(&mut panel).await);
        let left = computer.scene.devices.record(PROFILE).unwrap();
        assert_eq!(left.is_some(), kept, "{plan} {addresses:?}");
    }
}
