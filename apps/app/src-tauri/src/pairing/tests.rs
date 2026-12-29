//! Synthetic hubs and key stores only. The panel is pressed as the approval window presses it.

mod hub;
mod two_computers;

use std::{
    fs,
    slice::from_ref,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering::SeqCst},
    },
    time::Duration,
};

use draftyak_desktop_pairing::SpentCode;
use draftyak_transport::{
    CodecError, RefusalCode,
    key_store::{HubPairing, StoreError, testing::TestStore},
    payload::{Payload, hub_id},
    tls::DialError,
};
use serde_json::{Value, json};
use tokio::{
    sync::Notify,
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

use self::hub::{Code, EPOCH, Hub, PATIENCE, assert_without_code};
use super::{
    Connector, Now, Problem, Setup, Stage, Surroundings,
    connect::Connect,
    device_name,
    intake::{Intake, Place},
    record::{FILE, Kept, Records, Waiting},
};
use crate::{
    approval::{
        desk::PANEL_BUSY,
        panel::{Block, Form, Next, Panel, Press, Style},
    },
    autostart::tests::Folder,
    clipboard::{Answer, Clipboard, tests::Board},
    instance::{PairingLink, PendingLink},
    transport_adapter::tests::{PROFILE, opened},
    trust::{HubStanding, HubTrust, TrustError},
};

const NOW: u64 = 1_792_342_800_000;
const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";

const FIRST: &str = "Connect to a hub";
const CONSENT: &str = "Connect to this hub?";
const CONNECTING: &str = "Connecting";
const COMPARE: &str = "Compare the numbers";
const WAITING: &str = "Waiting for the hub";
const CONNECTED: &str = "Connected";
const ENDED: &str = "Not connected";

/// What stays when the app ends.
struct Computer {
    store: TestStore,
    folder: Folder,
    clock: Arc<AtomicU64>,
    board: Board,
    pace: Duration,
}

struct Host {
    trust: Mutex<Option<HubTrust>>,
    /// Opens only when it is asked for.
    closed: Mutex<Option<HubTrust>>,
    asked: AtomicU64,
    runs_a_hub: AtomicBool,
    changes: AtomicU64,
}

impl Host {
    fn new(trust: Option<HubTrust>, closed: Option<HubTrust>) -> Arc<Self> {
        Arc::new(Self {
            trust: Mutex::new(trust),
            closed: Mutex::new(closed),
            asked: AtomicU64::new(0),
            runs_a_hub: AtomicBool::new(false),
            changes: AtomicU64::new(0),
        })
    }
}

impl Surroundings for Host {
    fn runs_a_hub(&self) -> bool {
        self.runs_a_hub.load(SeqCst)
    }
    fn trust(&self) -> Option<HubTrust> {
        self.trust.lock().unwrap().clone()
    }
    fn open(&self) {
        if let Some(trust) = self.closed.lock().unwrap().take() {
            *self.trust.lock().unwrap() = Some(trust);
        }
        self.asked.fetch_add(1, SeqCst);
    }
    fn refusal(&self) -> Option<StoreError> {
        let refused = self.asked.load(SeqCst) > 0 && self.trust().is_none();
        refused.then_some(StoreError::Unavailable)
    }
    fn changed(&self) {
        self.changes.fetch_add(1, SeqCst);
    }
}

/// One run of the app.
struct App {
    connector: Connector,
    host: Arc<Host>,
}

impl Computer {
    fn new() -> Self {
        Self {
            store: TestStore::new(),
            folder: Folder::new(),
            clock: Arc::new(AtomicU64::new(NOW)),
            board: Board::default(),
            pace: Duration::from_millis(10),
        }
    }

    async fn start(&self) -> App {
        let trust = opened(&self.store, PROFILE).await;
        self.start_in(Host::new(Some(trust), None)).await
    }

    async fn start_in(&self, host: Arc<Host>) -> App {
        self.start_with(host, Arc::new(self.board.clone())).await
    }

    async fn start_with(&self, host: Arc<Host>, clipboard: Arc<dyn Clipboard>) -> App {
        let clock = self.clock.clone();
        let connector = Connector::open(Setup {
            surroundings: host.clone(),
            clipboard,
            folder: self.folder.join(""),
            device_name: "Office PC".into(),
            now: Now::new(move || clock.load(SeqCst)),
            pace: self.pace,
        })
        .await;
        App { connector, host }
    }

    /// Waits until the record no longer names a waiting device.
    async fn until_nothing_waits(&self) -> Kept {
        let records = Records::new(&self.folder.join(""));
        eventually(|| Some(records.read(NOW)).filter(|kept| kept.waiting.is_none())).await
    }
}

impl App {
    fn standing(&self) -> HubStanding {
        self.host.trust().unwrap().standing()
    }

    /// Opens the panel with `code` and lets the owner agree to connect.
    async fn agreed(&self, code: &Code) -> Connect {
        self.connector.offer(&code.text()).unwrap();
        let mut panel = self.connector.panel();
        assert_eq!(panel.form().title, CONSENT);
        press(&mut panel, "connect").await;
        panel
    }

    async fn comparing(&self, code: &Code) -> Connect {
        let mut panel = self.agreed(code).await;
        until(&mut panel, COMPARE).await;
        panel
    }

    async fn waiting(&self, code: &Code) -> Connect {
        let mut panel = self.comparing(code).await;
        assert_eq!(press(&mut panel, "match").await.title, WAITING);
        panel
    }
}

async fn eventually<T>(mut look: impl FnMut() -> Option<T>) -> T {
    let looking = async {
        loop {
            if let Some(found) = look() {
                return found;
            }
            sleep(Duration::from_millis(5)).await;
        }
    };
    timeout(PATIENCE, looking).await.expect("this never came")
}

/// Presses a button that the form on show really has, and returns the next form.
async fn press(panel: &mut Connect, action: &str) -> Form {
    let form = panel.form();
    assert!(
        form.buttons
            .iter()
            .any(|button| button.action == action && button.enabled),
        "{action} in {form:?}"
    );
    let press = Press {
        action: action.into(),
        ..Press::default()
    };
    assert!(matches!(panel.press(press).await, Next::Again));
    panel.form()
}

/// Asks the panel again, as the window does, until it shows the form with this title.
async fn until(panel: &mut Connect, title: &str) -> Form {
    eventually(|| {
        let _ = panel.refresh();
        Some(panel.form()).filter(|form| form.title == title)
    })
    .await
}

async fn until_shown(panel: &mut Connect, part: &str) -> Form {
    eventually(|| {
        let _ = panel.refresh();
        Some(panel.form()).filter(|form| shown(form).contains(part))
    })
    .await
}

fn shown(form: &Form) -> String {
    serde_json::to_string(form).unwrap()
}

fn numbers(form: &Form) -> Option<String> {
    form.blocks.iter().find_map(|block| match block {
        Block::Code { groups, .. } => Some(groups.concat()),
        _ => None,
    })
}

/// The form of a pairing that ended, with this fixed code and without a word of its own code.
#[track_caller]
fn assert_ended(form: &Form, code: &str) {
    let shown = shown(form);
    assert_eq!(form.title, ENDED, "{shown}");
    assert!(shown.contains(&format!("\"{code}\"")), "{code} in {shown}");
    assert_without_code(&shown);
}

fn all_rights() -> Value {
    json!({ "confirmed": true, "capabilities": ["read", "draft", "organize", "approve", "admin"] })
}

fn closed_port() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().to_string()
}

#[tokio::test]
async fn a_hub_is_trusted_only_once_it_says_that_it_confirmed_this_device() {
    let (computer, mut hub) = (Computer::new(), Hub::start().await);
    let app = computer.start().await;
    let dead = closed_port();
    let code = Code {
        addresses: vec![dead.clone(), hub.address.clone()],
        ..hub.code(0)
    };
    app.connector.offer(&code.text()).unwrap();
    let mut panel = app.connector.panel();
    let consent = panel.form();
    assert_eq!(consent.title, CONSENT);
    for part in ["Kitchen hub", &hub.id(), &dead, &hub.address] {
        assert!(shown(&consent).contains(part), "{part}");
    }
    assert_without_code(&shown(&consent));
    assert_eq!(app.connector.stage(), Stage::Pairing);
    sleep(Duration::from_millis(50)).await;
    assert_eq!(hub.counts().await, [0; 3], "a code alone connects nothing");

    assert_eq!(press(&mut panel, "connect").await.title, CONNECTING);
    let compare = until(&mut panel, COMPARE).await;
    assert_eq!(hub.event("claim").await["name"], "Office PC");
    assert_eq!(
        hub.event("revealed").await["number"],
        numbers(&compare).unwrap()
    );
    assert!(
        compare
            .buttons
            .iter()
            .all(|button| button.style == Style::Plain),
        "neither answer is the default"
    );
    assert_eq!(app.standing(), HubStanding::Unpaired);

    let waiting = press(&mut panel, "match").await;
    assert_eq!((waiting.title, waiting.waiting), (WAITING, true));
    assert_eq!(numbers(&waiting), numbers(&compare));
    assert_eq!(app.connector.stage(), Stage::Unconfirmed);
    for _ in 0..3 {
        hub.event("status").await;
    }
    assert_eq!(app.connector.stage(), Stage::Unconfirmed);
    hub.answer(json!({ "confirmed": true, "capabilities": ["read", "approve"] }));
    until_shown(&mut panel, "not with all the rights").await;
    assert_eq!(app.standing(), HubStanding::Unpaired);

    let changes = app.host.changes.load(SeqCst);
    hub.answer(all_rights());
    let connected = until(&mut panel, CONNECTED).await;
    assert!(shown(&connected).contains(&hub.id()));
    assert_eq!(app.standing(), HubStanding::Paired(hub.id()));
    assert_eq!(app.connector.stage(), Stage::None);
    assert!(app.host.changes.load(SeqCst) > changes);
    let trust = app.host.trust().unwrap();
    let admission = trust.admit().unwrap();
    let pairing = admission.hub().pairing();
    assert_eq!((pairing.device_id(), pairing.epoch()), (DEVICE, EPOCH));
    assert_eq!(pairing.addresses(), [hub.address.clone(), dead]);
    assert_eq!(computer.until_nothing_waits().await.spent.len(), 1);
    assert_eq!(hub.counts().await[1..], [1, 1]);
}

#[tokio::test]
async fn the_owners_consent_opens_the_keys_and_a_code_alone_does_not() {
    let computer = Computer::new();
    computer.store.fail_reads(true).unwrap();
    let trust = opened(&computer.store, PROFILE).await;
    let app = computer.start_in(Host::new(None, Some(trust))).await;
    let code = Code {
        addresses: vec![closed_port()],
        ..Code::of(1)
    };
    app.connector.offer(&code.text()).unwrap();
    let mut panel = app.connector.panel();
    assert_eq!(panel.form().title, CONSENT);
    assert!(app.host.trust().is_none());
    press(&mut panel, "connect").await;
    assert_ended(&until(&mut panel, ENDED).await, "STORE_UNAVAILABLE");
    assert!(app.host.trust().is_some());
    // Unlocked now, the keys are read again. No hub saw this code, so it stays good.
    computer.store.fail_reads(false).unwrap();
    for _ in 0..2 {
        assert_eq!(press(&mut panel, "again").await.title, FIRST);
        assert_eq!(app.connector.offer(&code.text()), Ok(()));
        until(&mut panel, CONSENT).await;
        press(&mut panel, "connect").await;
        assert_ended(&until(&mut panel, ENDED).await, "HUB_UNREACHABLE");
    }
}

#[tokio::test]
async fn a_key_store_that_does_not_open_is_told_at_once_and_opened_only_on_request() {
    let (computer, mut hub) = (Computer::new(), Hub::start().await);
    let app = computer.start_in(Host::new(None, None)).await;
    let mut panel = app.agreed(&hub.code(0)).await;
    let told = timeout(Duration::from_secs(20), until(&mut panel, ENDED)).await;
    assert_ended(&told.unwrap(), "STORE_UNAVAILABLE");
    assert_eq!(hub.counts().await, [0; 3]);

    let app = computer.start().await;
    let panel = app.waiting(&hub.code(1)).await;
    let records = Records::new(&computer.folder.join(""));
    eventually(|| records.read(NOW).waiting).await;
    drop((app, panel));
    let app = computer.start_in(Host::new(None, None)).await;
    let mut panel = app.connector.panel();
    until_shown(&mut panel, "keeps its keys").await;
    sleep(Duration::from_millis(100)).await;
    let asked = app.host.asked.load(SeqCst);
    assert!(asked <= 2, "by the start and the panel: {asked}");
    let trust = opened(&computer.store, PROFILE).await;
    *app.host.closed.lock().unwrap() = Some(trust);
    hub.answer(all_rights());
    let form = press(&mut panel, "again").await;
    assert!(!shown(&form).contains("keeps its keys"));
    until(&mut panel, CONNECTED).await;
    assert_eq!(app.host.asked.load(SeqCst), asked + 1);
}

#[tokio::test]
async fn native_code_takes_a_copied_code_or_link_and_tells_nothing_about_another_text() {
    let computer = Computer::new();
    let app = computer.start().await;
    let mut panel = app.connector.panel();
    let first = panel.form();
    assert_eq!(first.title, FIRST);
    assert!(
        first
            .blocks
            .iter()
            .all(|block| matches!(block, Block::Text { .. })),
        "the page has no field for a code"
    );
    let good = Code::of(1).text();
    let late = Code {
        until_ms: NOW - 1,
        ..Code::of(1)
    };
    let hidden = Code {
        name: "Kit\u{202e}chen".into(),
        ..Code::of(1)
    };
    let oversized = format!("{good}{}", "A".repeat(1000));
    for (copied, problem) in [
        (None, Problem::Clipboard),
        (Some(""), Problem::NoCode),
        (Some("123456"), Problem::NoCode),
        (Some("a password of something else"), Problem::NoCode),
        (
            Some("https://hub.example/#draftyak-pair:v1:AAAA"),
            Problem::NoCode,
        ),
        (Some(&good.replace(":v1:", ":v2:")), Problem::NoCode),
        (Some("draftyak-pair:v1:"), Problem::NoCode),
        (Some(&format!("The code is {good}")), Problem::NoCode),
        (Some(&format!("{good} {good}")), Problem::NoCode),
        (Some(&oversized), Problem::NoCode),
        (
            Some(&good[..good.len() - 4]),
            Problem::Code(CodecError::Encoding),
        ),
        (
            Some(&hidden.text()),
            Problem::Code(CodecError::PayloadInvalid),
        ),
        (Some(&late.text()), Problem::Code(CodecError::Expired)),
    ] {
        computer.board.hold(copied);
        let form = press(&mut panel, "paste").await;
        assert_eq!(form.title, FIRST);
        assert_eq!(form.problem.as_deref(), Some(problem.text()));
        assert_without_code(&shown(&form));
        let text = copied.unwrap_or_default();
        assert!(text.is_empty() || !shown(&form).contains(text), "{text}");
        assert_eq!(app.connector.stage(), Stage::None);
    }
    for copied in [good.clone(), format!("  draftyak://pair#{good} \r\n")] {
        computer.board.hold(Some(&copied));
        let form = press(&mut panel, "paste").await;
        assert_eq!((form.title, form.problem.as_deref()), (CONSENT, None));
        assert_without_code(&shown(&form));
        assert_eq!(press(&mut panel, "another").await.title, FIRST);
        assert_eq!(app.connector.stage(), Stage::None);
    }
}

#[tokio::test]
async fn different_numbers_or_no_answer_in_time_end_the_pairing() {
    let (computer, mut hub) = (Computer::new(), Hub::start().await);
    let app = computer.start().await;
    let mut panel = app.comparing(&hub.code(0)).await;
    let ended = press(&mut panel, "differ").await;
    assert_ended(&ended, "PAIR_NUMBERS_DIFFER");
    assert!(shown(&ended).contains("Don't go on"));

    for late_press in [false, true] {
        computer.clock.store(NOW, SeqCst);
        let mut panel = app.comparing(&hub.code(1 + u8::from(late_press))).await;
        computer.clock.fetch_add(330_001, SeqCst);
        let ended = if late_press {
            press(&mut panel, "match").await
        } else {
            until(&mut panel, ENDED).await
        };
        assert_ended(&ended, "PAIR_EXPIRED");
    }
    assert_eq!(app.connector.stage(), Stage::None);
    assert_eq!(app.standing(), HubStanding::Unpaired);
    // Nobody ever asked whether the hub confirmed this device.
    assert_eq!(hub.counts().await, [3; 3]);
}

#[tokio::test]
async fn closing_the_window_ends_a_claim_that_the_hub_has_not_answered() {
    let (computer, mut hub) = (Computer::new(), Hub::planned("hang", "accept").await);
    let app = computer.start().await;
    let mut panel = app.agreed(&hub.code(0)).await;
    hub.event("claim").await;
    let _ = panel.refresh();
    assert_eq!(panel.form().title, CONNECTING);
    let cancel = Press {
        action: "cancel".into(),
        ..Press::default()
    };
    assert!(matches!(panel.press(cancel).await, Next::Close));
    panel.closed();
    hub.event("closed").await;
    assert_eq!(app.connector.stage(), Stage::None);
    assert_eq!(app.standing(), HubStanding::Unpaired);
    assert_eq!(app.connector.panel().form().title, FIRST);
}

#[tokio::test]
async fn another_hubs_key_gets_no_claim() {
    let (computer, mut hub) = (Computer::new(), Hub::start().await);
    let app = computer.start().await;
    let code = Code {
        pin: [9; 32],
        ..hub.code(0)
    };
    let mut panel = app.agreed(&code).await;
    assert_ended(&until(&mut panel, ENDED).await, "HUB_IDENTITY_MISMATCH");
    assert_eq!(hub.counts().await[1..], [0, 0]);
}

#[tokio::test]
async fn the_hubs_refusal_is_told_with_its_fixed_code() {
    let computer = Computer::new();
    let app = computer.start().await;
    for (claim, reveal, code) in [
        ("PAIR_WINDOW_CLOSED", "accept", "PAIR_WINDOW_CLOSED"),
        ("drop", "accept", "HUB_UNANSWERED"),
        (
            "accept",
            "PAIR_COMMITMENT_MISMATCH",
            "PAIR_COMMITMENT_MISMATCH",
        ),
    ] {
        let mut hub = Hub::planned(claim, reveal).await;
        let mut panel = app.agreed(&hub.code(claim.len() as u8 % 8)).await;
        assert_ended(&until(&mut panel, ENDED).await, code);
        assert_eq!(hub.counts().await[1], 1, "one claim from one code");
    }
    assert_eq!(app.standing(), HubStanding::Unpaired);
}

#[tokio::test]
async fn a_restart_ends_what_the_owner_had_not_agreed_to_and_keeps_the_rest() {
    let computer = Computer::new();
    let mut hub = Hub::planned("hang", "accept").await;
    let code = hub.code(0);
    let app = computer.start().await;
    app.connector.offer(&code.text()).unwrap();
    drop(app);
    let app = computer.start().await;
    assert_eq!(app.connector.stage(), Stage::None);
    let panel = app.agreed(&code).await;
    hub.event("claim").await;
    drop((app, panel));
    hub.event("closed").await;
    let app = computer.start().await;
    // This hub accepted nothing from the code.
    assert_eq!(app.connector.offer(&code.text()), Ok(()));

    let mut hub = Hub::planned("accept", "hang").await;
    let code = hub.code(1);
    let panel = app.agreed(&code).await;
    hub.event("reveal").await;
    drop((app, panel));
    hub.event("closed").await;
    let app = computer.start().await;
    assert_eq!(app.connector.stage(), Stage::None);
    assert_eq!(app.connector.offer(&code.text()), Err(Problem::CodeUsed));

    let mut hub = Hub::start().await;
    let code = hub.code(2);
    drop((app.comparing(&code).await, app));
    let app = computer.start().await;
    assert_eq!(app.connector.offer(&code.text()), Err(Problem::CodeUsed));
    assert_eq!(app.standing(), HubStanding::Unpaired);

    let panel = app.waiting(&hub.code(3)).await;
    let records = Records::new(&computer.folder.join(""));
    eventually(|| records.read(NOW).waiting).await;
    drop((app, panel));
    let written = fs::read_to_string(computer.folder.join(FILE)).unwrap();
    assert_without_code(&written);
    computer.store.fail_reads(true).unwrap();
    let app = computer.start().await;
    assert_eq!(app.connector.stage(), Stage::Unconfirmed);
    let mut panel = app.connector.panel();
    assert_eq!(panel.form().title, WAITING);
    assert_eq!(numbers(&panel.form()), None);
    until_shown(&mut panel, "keeps its keys").await;
    panel.closed();
    assert_eq!(app.connector.stage(), Stage::Unconfirmed);
    computer.store.fail_reads(false).unwrap();
    let mut panel = app.connector.panel();
    eventually(|| {
        let _ = panel.refresh();
        (!shown(&panel.form()).contains("keeps its keys")).then_some(())
    })
    .await;

    // The hub's word counts, but it has to be stored before it does.
    computer.store.fail_writes(true).unwrap();
    hub.answer(all_rights());
    until_shown(&mut panel, "keeps its keys").await;
    assert_eq!(app.connector.stage(), Stage::Unconfirmed);
    computer.store.fail_writes(false).unwrap();
    until(&mut panel, CONNECTED).await;
    assert_eq!(app.standing(), HubStanding::Paired(hub.id()));
    computer.until_nothing_waits().await;
    let app = computer.start().await;
    assert_eq!(app.connector.stage(), Stage::None);
    assert_eq!(app.standing(), HubStanding::Paired(hub.id()));
}

#[tokio::test]
async fn a_waiting_device_gives_up_when_the_hub_will_not_have_it() {
    let (computer, mut hub) = (Computer::new(), Hub::start().await);
    let app = computer.start().await;
    for (window, answer, code) in [
        (0, Value::Null, "PAIR_DEVICE_DISMISSED"),
        (
            1,
            json!({ "deviceId": "01JAZ3W3B6Q8M2V0G5T9K4X7RJ" }),
            "HUB_OTHER_DEVICE",
        ),
        (2, json!({ "epoch": EPOCH + 1 }), "HUB_OTHER_DEVICE"),
    ] {
        hub.answer(json!({}));
        let mut panel = app.waiting(&hub.code(window)).await;
        hub.event("status").await;
        hub.answer(answer);
        assert_ended(&until(&mut panel, ENDED).await, code);
        assert_eq!(app.connector.stage(), Stage::None);
        computer.until_nothing_waits().await;
    }
    hub.answer(json!({}));
    let mut panel = app.waiting(&hub.code(3)).await;
    assert_ended(&press(&mut panel, "stop").await, "PAIR_CANCELLED");
    computer.until_nothing_waits().await;

    let mut panel = app.waiting(&hub.code(4)).await;
    let trust = app.host.trust().unwrap();
    trust.begin_pairing([9; 32]).await.unwrap();
    assert_ended(&until(&mut panel, ENDED).await, "PAIR_KEYS_MISSING");

    let mut panel = app.waiting(&hub.code(5)).await;
    computer.clock.fetch_add(330_001, SeqCst);
    assert_ended(&until(&mut panel, ENDED).await, "PAIR_EXPIRED");
    assert_eq!(app.standing(), HubStanding::Unpaired);
}

#[tokio::test]
async fn a_crash_after_the_hub_was_stored_leaves_nothing_waiting() {
    let computer = Computer::new();
    let trust = opened(&computer.store, PROFILE).await;
    let keys = trust.begin_pairing([7; 32]).await.unwrap();
    let pairing = HubPairing::new(DEVICE, EPOCH, &[closed_port()]).unwrap();
    trust.complete_pairing(keys, pairing.clone()).await.unwrap();
    let kept = Kept {
        waiting: Some(Waiting {
            hub_pin: [7; 32],
            pairing,
            until_ms: NOW + 1,
        }),
        ..Kept::default()
    };
    Records::new(&computer.folder.join(""))
        .write(1, &kept)
        .unwrap();
    let app = computer.start().await;
    eventually(|| (app.connector.stage() == Stage::None).then_some(())).await;
    computer.until_nothing_waits().await;
    assert_eq!(app.standing(), HubStanding::Paired(hub_id(&[7; 32])));
}

#[tokio::test]
async fn what_a_hub_calls_itself_is_marked_and_never_beside_the_numbers() {
    let (computer, hub) = (Computer::new(), Hub::start().await);
    let app = computer.start().await;
    for (window, name, expected) in [
        (0, "They match", r#""value":["They match"],"note":"#),
        (1, "918273", r#""value":["918273"],"note":"#),
        (
            2,
            "Hub\u{200d}7",
            r#""value":["Hub",{"mark":"U+200D","times":1},"7"],"note":"#,
        ),
    ] {
        let code = Code {
            name: name.into(),
            ..hub.code(window)
        };
        app.connector.offer(&code.text()).unwrap();
        let mut panel = app.connector.panel();
        let consent = shown(&panel.form());
        assert!(consent.contains(expected), "{consent}");
        press(&mut panel, "connect").await;
        let compare = until(&mut panel, COMPARE).await;
        let beside = serde_json::to_string(&compare.blocks).unwrap();
        let visible = name.split('\u{200d}').next().unwrap();
        assert!(!beside.contains(visible), "{visible} in {beside}");
        assert_eq!(numbers(&compare).unwrap().len(), 6);
        panel.closed();
    }
}

/// The approval window, as far as an intake knows it.
#[derive(Clone, Default)]
struct Window {
    open: Arc<Mutex<Option<Box<dyn Panel>>>>,
    asked: Arc<Mutex<Vec<Place>>>,
    /// Another matter is open in it.
    taken: Arc<AtomicBool>,
    /// A press runs in it.
    pressed: Arc<AtomicBool>,
}

impl Window {
    fn intake(&self, app: &App) -> Intake {
        let window = self.clone();
        let show = move |mut panel: Box<dyn Panel>, place| {
            panel.form();
            let taken = place == Place::IfFree && window.taken.load(SeqCst);
            let shown = if taken || window.pressed.load(SeqCst) {
                panel.closed();
                Err(PANEL_BUSY)
            } else {
                if let Some(mut old) = window.open.lock().unwrap().replace(panel) {
                    old.closed();
                }
                Ok(())
            };
            // Last, because a test on another thread looks at the panel as soon as this is there.
            window.asked.lock().unwrap().push(place);
            shown
        };
        Intake::new(app.connector.clone(), Box::new(show))
    }

    fn form(&self) -> Form {
        let mut open = self.open.lock().unwrap();
        let panel = open.as_mut().unwrap();
        let _ = panel.refresh();
        panel.form()
    }

    fn asked(&self) -> usize {
        self.asked.lock().unwrap().len()
    }
}

fn link(code: &Code) -> PairingLink {
    PairingLink::parse(&format!("draftyak://pair#{}", code.text())).unwrap()
}

#[tokio::test]
async fn of_two_links_the_newer_one_counts_and_neither_connects() {
    let computer = Computer::new();
    let app = computer.start().await;
    let (window, pending) = (Window::default(), PendingLink::default());
    let intake = window.intake(&app);
    assert_eq!(intake.link(&pending), Ok(()));
    assert_eq!(window.asked(), 0, "there is no link");

    pending.put(link(&Code::of(1)));
    assert_eq!(intake.link(&pending), Ok(()));
    let mut first = app.connector.panel();
    assert!(shown(&first.form()).contains(&hub_id(&[1; 32])));
    pending.put(link(&Code::of(2)));
    pending.put(link(&Code::of(3)));
    assert_eq!(intake.link(&pending), Ok(()));
    let places = [Place::IfFree, Place::Take];
    assert_eq!(*window.asked.lock().unwrap(), places);
    let form = window.form();
    assert_eq!(form.title, CONSENT);
    assert!(shown(&form).contains(&hub_id(&[3; 32])));
    assert_without_code(&shown(&form));

    // A press on the form of the first link must not connect to the hub of the last.
    press(&mut first, "connect").await;
    assert_eq!(window.form().title, CONSENT);
    first.closed();
    assert_eq!(app.connector.stage(), Stage::Pairing);
}

#[tokio::test]
async fn a_link_disturbs_neither_a_running_pairing_nor_another_matter() {
    let (computer, hub) = (Computer::new(), Hub::start().await);
    let app = computer.start().await;
    let (window, pending) = (Window::default(), PendingLink::default());
    let intake = window.intake(&app);

    window.taken.store(true, SeqCst);
    pending.put(link(&hub.code(0)));
    assert_eq!(intake.link(&pending), Err("PANEL_BUSY"));
    assert_eq!(app.connector.stage(), Stage::None);
    window.taken.store(false, SeqCst);
    // The owner's own button still finds that link.
    assert_eq!(intake.open(&pending), Ok(()));
    assert_eq!(window.form().title, CONSENT);

    let mut panel = app.comparing(&hub.code(0)).await;
    // The window closes what the new panel takes the place of.
    window.open.lock().unwrap().take().unwrap().closed();
    let six = numbers(&panel.form());
    pending.put(link(&Code::of(5)));
    assert_eq!(intake.link(&pending), Err("PAIR_BUSY"));
    assert_eq!(window.asked(), 2, "the panel on show says it");
    let form = until_shown(&mut panel, "A pairing is running").await;
    assert_eq!((form.title, numbers(&form)), (COMPARE, six));
    let form = press(&mut panel, "match").await;
    assert_eq!((form.title, form.problem), (WAITING, None));
    panel.closed();

    pending.put(link(&Code::of(5)));
    assert_eq!(intake.link(&pending), Err("PAIR_BUSY"));
    assert_eq!(window.asked(), 3);
    let form = window.form();
    assert_eq!(form.title, WAITING);
    assert_eq!(form.problem.as_deref(), Some(Problem::Busy.text()));
    let mut panel = window.open.lock().unwrap().take().unwrap();
    let stop = Press {
        action: "stop".into(),
        ..Press::default()
    };
    let _ = panel.press(stop).await;
    let form = panel.form();
    assert_ended(&form, "PAIR_CANCELLED");
    assert_eq!(form.problem, None);
}

/// Another program that takes its time to hand its text over.
struct Slow(Arc<Notify>);

impl Clipboard for Slow {
    fn text(&self, _longest: usize) -> Answer<'_, Option<Zeroizing<String>>> {
        Box::pin(async {
            self.0.notified().await;
            Ok(None)
        })
    }

    fn copy(&self, _text: Zeroizing<String>) -> Answer<'_, ()> {
        unreachable!("this side only pastes")
    }
}

#[tokio::test]
async fn a_link_that_comes_during_a_slow_paste_is_shown_after_it_and_ends_with_the_window() {
    let computer = Computer::new();
    let trust = opened(&computer.store, PROFILE).await;
    let answered = Arc::new(Notify::new());
    let host = Host::new(Some(trust), None);
    let app = computer
        .start_with(host, Arc::new(Slow(answered.clone())))
        .await;
    let (window, pending) = (Window::default(), PendingLink::default());
    let intake = window.intake(&app);
    let mut panel = app.connector.panel();
    window.pressed.store(true, SeqCst);
    let form = {
        let link_comes = async {
            pending.put(link(&Code::of(3)));
            assert_eq!(intake.link(&pending), Ok(()));
            assert!(pending.take().is_none(), "it isn't shown twice");
            answered.notify_one();
        };
        tokio::join!(press(&mut panel, "paste"), link_comes).0
    };
    assert_eq!((form.title, form.problem.as_deref()), (CONSENT, None));
    assert!(shown(&form).contains(&hub_id(&[3; 32])));
    assert_eq!(app.connector.stage(), Stage::Pairing);
    panel.closed();
    assert_eq!(app.connector.stage(), Stage::None);
}

#[cfg(all(feature = "desktop", feature = "desktop-tests"))]
#[tokio::test]
async fn a_further_start_has_the_hub_asked_at_once_and_brings_its_link() {
    use crate::{
        instance::{LaunchRequest, desktop::serve},
        shell::OpeningMain,
    };
    use tauri::{Manager, test::mock_app};

    let (mut computer, mut hub) = (Computer::new(), Hub::start().await);
    // By itself the app would ask again after a minute.
    computer.pace = Duration::from_secs(60);
    let running = computer.start().await;
    running.waiting(&hub.code(0)).await.closed();
    while timeout(Duration::from_secs(1), hub.event("status"))
        .await
        .is_ok()
    {}

    let (app, window) = (mock_app(), Window::default());
    app.manage(OpeningMain::default());
    app.manage(PendingLink::default());
    app.manage(window.intake(&running));
    for request in [LaunchRequest::Show, LaunchRequest::Pair(link(&Code::of(5)))] {
        assert!(serve(app.handle(), request));
        let asked = timeout(Duration::from_secs(20), hub.event("status")).await;
        assert!(asked.is_ok(), "the hub isn't asked");
    }
    eventually(|| (window.asked() == 1).then_some(())).await;
    let form = window.form();
    assert_eq!(form.title, WAITING);
    assert_eq!(form.problem.as_deref(), Some(Problem::Busy.text()));
}

#[cfg(all(feature = "desktop", feature = "desktop-tests"))]
#[test]
fn every_start_asks_once_for_the_links_of_its_profile() {
    use super::native::start;
    use crate::profile::{ProfileChoice, ProfileName};

    let work = ProfileChoice::Named(ProfileName::new("work").unwrap());
    for choice in [ProfileChoice::Default, work] {
        let (app, mut asked) = (tauri::test::mock_app(), Vec::new());
        let show = Box::new(|_: Box<dyn Panel>, _| unreachable!("no link came"));
        let register = |choice: &ProfileChoice| asked.push(choice.clone());
        start(app.handle(), &choice, Host::new(None, None), show, register);
        assert_eq!(asked, [choice]);
    }
}

#[tokio::test]
async fn a_profile_that_has_a_hub_refuses_links_and_says_why() {
    let computer = Computer::new();
    let app = computer.start().await;
    let (window, pending) = (Window::default(), PendingLink::default());
    let intake = window.intake(&app);
    pending.put(link(&Code::of(1)));
    assert_eq!(intake.link(&pending), Ok(()));
    app.host.runs_a_hub.store(true, SeqCst);
    let mut panel = window.open.lock().unwrap().take().unwrap();
    let connect = Press {
        action: "connect".into(),
        ..Press::default()
    };
    let _ = panel.press(connect).await;
    assert_ended(&panel.form(), "PAIR_HUB_MODE");
    *window.open.lock().unwrap() = Some(panel);
    pending.put(link(&Code::of(1)));
    assert_eq!(intake.link(&pending), Err("PAIR_HUB_MODE"));
    let form = window.form();
    assert_ended(&form, "PAIR_HUB_MODE");
    assert!(form.buttons.iter().all(|button| button.action == "close"));
    let asked = window.asked();
    assert_eq!(intake.open(&pending), Err("PAIR_HUB_MODE"));

    app.host.runs_a_hub.store(false, SeqCst);
    let trust = app.host.trust().unwrap();
    let keys = trust.begin_pairing([7; 32]).await.unwrap();
    let pairing = HubPairing::new(DEVICE, EPOCH, &[]).unwrap();
    trust.complete_pairing(keys, pairing).await.unwrap();
    assert_eq!(intake.open(&pending), Err("HUB_ALREADY_PAIRED"));
    computer.store.replace_record(PROFILE, b"{}").unwrap();
    assert!(trust.reload().await.is_err());
    assert_eq!(intake.open(&pending), Err("STORE_CORRUPT"));
    assert_eq!(window.asked(), asked, "the main window shows these reasons");
}

#[test]
fn the_record_survives_a_restart_and_a_damaged_one_admits_no_earlier_code() {
    let folder = Folder::new();
    let records = Records::new(&folder.join(""));
    assert_eq!(records.read(NOW), Kept::default());
    let pairing = HubPairing::new(DEVICE, EPOCH, from_ref(&closed_port())).unwrap();
    let kept = Kept {
        floor_ms: 5,
        spent: vec![SpentCode::new([1; 16], NOW + 1)],
        waiting: Some(Waiting {
            hub_pin: [7; 32],
            pairing,
            until_ms: NOW + 2,
        }),
    };
    records.write(2, &kept).unwrap();
    assert_eq!(records.read(NOW), kept);
    records.write(1, &Kept::default()).unwrap();
    assert_eq!(records.read(NOW), kept, "an earlier state came late");
    assert_eq!(fs::read_dir(folder.join("")).unwrap().count(), 1);

    let path = folder.join(FILE);
    let whole = fs::read_to_string(&path).unwrap();
    for damaged in [
        String::new(),
        "{}".into(),
        whole.replace("\"v\":1", "\"v\":2"),
        whole.replace("floorMs", "floor"),
        whole[..whole.len() - 1].into(),
        " ".repeat(70_000) + &whole,
    ] {
        fs::write(&path, damaged).unwrap();
        let unknown = records.read(NOW);
        assert_eq!(unknown, Kept::unknown(NOW));
        // The hub shows a code for five minutes.
        assert!(unknown.floor_ms > NOW + 300_000);
    }
    assert!(Records::new(&folder.no_folder()).write(1, &kept).is_err());
}

#[test]
fn this_computers_name_is_one_that_a_claim_may_carry() {
    let long = "é".repeat(70);
    for (name, expected) in [
        ("Office PC\n", "Office PC"),
        ("\u{202e}Kitchen\u{200b} Mac \u{a0}", "Kitchen Mac"),
        (&long, &"é".repeat(64)),
        ("", "Computer"),
        (" \u{2800}\u{fe0f} ", "Computer"),
    ] {
        let name = device_name(name);
        assert_eq!(name, expected);
        // A code's name keeps the same rule as a claim's.
        let code = Code {
            name,
            ..Code::of(1)
        };
        Payload::decode(&code.text(), NOW).unwrap();
    }
}

#[test]
fn a_blocked_local_network_is_named_only_where_the_system_blocks_one() {
    let no_route = |address: &str, macos| Problem::dial(address, DialError::NoRoute, macos);
    for local in [
        "192.168.1.7:7443",
        "10.0.0.2:7443",
        "172.16.0.1:7443",
        "169.254.7.7:7443",
        "[fd00::1]:7443",
        "[fe80::1]:7443",
        "kitchen:7443",
        "kitchen.local:7443",
    ] {
        assert_eq!(no_route(local, true), Problem::NetworkBlocked, "{local}");
        assert_eq!(no_route(local, false), Problem::Unreachable, "{local}");
    }
    for far in [
        "203.0.113.9:7443",
        "[2001:db8::1]:7443",
        "hub.example.com:7443",
    ] {
        assert_eq!(no_route(far, true), Problem::Unreachable, "{far}");
    }
    let refused = Problem::dial("10.0.0.2:7443", DialError::Unreachable, true);
    assert_eq!(refused, Problem::Unreachable);
    let stranger = Problem::dial("10.0.0.2:7443", DialError::WrongHub, true);
    assert_eq!(refused.telling(stranger), Problem::WrongHub);
    assert_eq!(stranger.telling(Problem::NetworkBlocked), Problem::WrongHub);
}

#[test]
fn every_reason_has_a_fixed_code_and_plain_words() {
    let reasons = [
        (Problem::NoCode, "PAIR_CLIPBOARD_NO_CODE"),
        (Problem::Clipboard, "PAIR_CLIPBOARD_UNAVAILABLE"),
        (Problem::Code(CodecError::Prefix), "PAIR_PREFIX"),
        (Problem::CodeUsed, "PAIR_CODE_USED"),
        (Problem::Busy, "PAIR_BUSY"),
        (Problem::HubHere, "PAIR_HUB_MODE"),
        (Problem::Unavailable, "PAIR_UNAVAILABLE"),
        (
            Problem::Trust(TrustError::AlreadyPaired),
            "HUB_ALREADY_PAIRED",
        ),
        (
            Problem::Trust(TrustError::Forgetting),
            "HUB_FORGET_UNFINISHED",
        ),
        (
            Problem::Trust(TrustError::Store(StoreError::Unavailable)),
            StoreError::Unavailable.code(),
        ),
        (
            Problem::Trust(TrustError::Store(StoreError::Corrupt)),
            StoreError::Corrupt.code(),
        ),
        (Problem::Record, "PAIR_RECORD_UNAVAILABLE"),
        (Problem::WrongHub, "HUB_IDENTITY_MISMATCH"),
        (Problem::NetworkBlocked, "PAIR_LOCAL_NETWORK_BLOCKED"),
        (Problem::Unreachable, "HUB_UNREACHABLE"),
        (
            Problem::Refused(RefusalCode::WindowClosed),
            "PAIR_WINDOW_CLOSED",
        ),
        (
            Problem::Refused(RefusalCode::CommitmentMismatch),
            "PAIR_COMMITMENT_MISMATCH",
        ),
        (Problem::Unanswered, "HUB_UNANSWERED"),
        (Problem::InvalidAnswer, "HUB_ANSWER_INVALID"),
        (Problem::Expired, "PAIR_EXPIRED"),
        (Problem::Cancelled, "PAIR_CANCELLED"),
        (Problem::NumbersDiffer, "PAIR_NUMBERS_DIFFER"),
        (Problem::OtherDevice, "HUB_OTHER_DEVICE"),
        (Problem::Dismissed, "PAIR_DEVICE_DISMISSED"),
        (Problem::KeysMissing, "PAIR_KEYS_MISSING"),
    ];
    for (reason, code) in reasons {
        assert_eq!(reason.code(), code);
        let text = reason.text();
        assert!(text.ends_with('.') && !text.contains('_'), "{text}");
        assert!(!text.contains("  "), "{text}");
    }
}
