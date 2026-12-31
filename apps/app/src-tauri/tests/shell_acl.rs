use std::{
    cell::Cell,
    collections::BTreeMap,
    fs,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use draftyak_desktop::{
    admin::{door::Door, removal_door::RemovalDoor},
    approval::{
        desk::Desk,
        operation::Asked,
        panel::{Block, Button, Form, Next, Panel, Press, Style, Work},
        send::hub::{Answer, Changes, Failure, Parties, SendHub, SendSource, Signed},
        time::Clock,
    },
    backup::Snapshot,
    device_store::DeviceStore,
    hub_api::HubApi,
    hub_host::{HUB_ALREADY_STARTED, HubHost, Parts, Preparation},
    onboarding::{self, FirstRun},
    quit::{
        flow::Page,
        site::{LABEL, SCHEME, Site},
    },
    shell::{self, Backups, Mode},
    sidecar::{Policy, StartMaterialUnavailable},
    window_security,
};
use draftyak_protocol::statements::send::SendStatement;
use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};
use tauri::{
    App, Context, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    http::{HeaderMap, Response},
    ipc::{CallbackFn, InvokeBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder},
    webview::InvokeRequest,
};
use tokio::sync::{oneshot, watch};
use zeroize::Zeroizing;

/// A host without a hub to start.
fn host() -> Arc<HubHost> {
    let records = TestStore::new();
    let parts = Parts {
        store: Box::new(move || records.open("dytest-shell").map(DeviceStore::from)),
        launch: Box::new(|| Err("DYTEST_NO_HUB")),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: Duration::from_secs(3600),
    };
    let material = || Err(StartMaterialUnavailable);
    let on_ready = Box::new(|_, _| -> Preparation { Box::pin(async { Ok(()) }) });
    Arc::new(HubHost::new(parts, Box::new(material), on_ready).unwrap())
}

/// Counts what the page's commands reach and starts the host, unless it has a refusal to give.
struct Steps {
    host: Arc<HubHost>,
    calls: Mutex<Vec<&'static str>>,
    refusal: Mutex<Option<&'static str>>,
}
impl Steps {
    fn take(&self, call: &'static str) -> Result<(), &'static str> {
        self.calls.lock().unwrap().push(call);
        self.refusal.lock().unwrap().map_or(Ok(()), Err)
    }
}
impl FirstRun for Steps {
    fn select(self: Arc<Self>, mode: Mode) -> onboarding::Work {
        let taken = self.take(match mode {
            Mode::Hub => "hub",
            Mode::Connect => "connect",
        });
        Box::pin(async move {
            taken?;
            match self.host.start(mode) {
                Err(HUB_ALREADY_STARTED) => Ok(()),
                started => started,
            }
        })
    }
    fn open_setup(self: Arc<Self>) -> onboarding::Work {
        let taken = self.take("setup");
        Box::pin(async move { taken })
    }
    fn open_restore(self: Arc<Self>) -> onboarding::Work {
        let taken = self.take("restore");
        Box::pin(async move { taken })
    }
}

fn bare_app() -> App<MockRuntime> {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.shell".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    shell::configure(mock_builder(), isolation)
        .build(context)
        .unwrap()
}

fn app_with_steps() -> (App<MockRuntime>, Arc<Steps>) {
    let (app, host) = (bare_app(), host());
    let steps = Arc::new(Steps {
        host: host.clone(),
        calls: Mutex::default(),
        refusal: Mutex::default(),
    });
    app.manage(host);
    app.manage(steps.clone() as Arc<dyn FirstRun>);
    (app, steps)
}

fn app() -> App<MockRuntime> {
    app_with_steps().0
}

fn invoke(
    window: &WebviewWindow<MockRuntime>,
    origin: &str,
    command: &str,
    body: Value,
) -> Result<Value, Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: Url::parse(origin).unwrap(),
            body: InvokeBody::Json(body),
            headers: HeaderMap::new(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|response| response.deserialize().unwrap())
}

/// Everything the main window's page may ask.
const COMMANDS: &[&str] = &[
    "admin_open",
    "backup_choose",
    "backup_start",
    "backup_state",
    "backup_stop",
    "backup_watch",
    "device_removal_open",
    "hub_events",
    "hub_events_stop",
    "hub_request",
    "open_link",
    "review_open",
    "shell_forget",
    "shell_open_pairing",
    "shell_open_restore",
    "shell_open_setup",
    "shell_retry",
    "shell_select_mode",
    "shell_state",
    "shell_watch",
    "slack_tokens_open",
];

/// Everything the approval window's page may ask.
const APPROVAL_COMMANDS: &[&str] = &["panel_close", "panel_press"];

/// A name that only one of these lists has can't be called, or gives the page no answer.
#[test]
fn each_list_of_commands_names_all_of_them() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR"));
    let read = |file: &str| {
        let text = fs::read_to_string(folder.join(file)).unwrap();
        text.replace("\r\n", "\n")
    };
    let between = |text: &str, from: &str, to: &str| {
        let (_, rest) = text.split_once(from).expect(from);
        rest.split_once(to).expect(to).0.to_owned()
    };
    let quoted = |text: &str| -> Vec<String> {
        let parts = text.split('"').skip(1).step_by(2);
        parts.map(str::to_owned).collect()
    };
    let sorted = |mut names: Vec<String>| {
        names.sort();
        names
    };
    let names = |names: &[&str]| sorted(names.iter().map(|name| (*name).to_owned()).collect());

    let all = names(&[COMMANDS, APPROVAL_COMMANDS].concat());
    let built = quoted(&between(&read("build.rs"), ".commands(&[", "]"));
    assert_eq!(sorted(built), all, "build.rs");
    let handled = between(&read("src/shell.rs"), "generate_handler![", "]");
    let handled = handled.split(',').map(str::trim);
    let handled =
        handled.filter_map(|path| path.rsplit("::").next().filter(|name| !name.is_empty()));
    assert_eq!(
        sorted(handled.map(str::to_owned).collect()),
        all,
        "generate_handler!"
    );

    let mut permissions = BTreeMap::new();
    for entry in fs::read_dir(folder.join("permissions")).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let text = read(path.to_str().unwrap());
            let name = quoted(&between(&text, "identifier = ", "\n")).remove(0);
            let commands = quoted(&between(&text, "commands.allow = [", "]"));
            assert!(permissions.insert(name, commands).is_none());
        }
    }
    let hook = read("isolation/hook.js");
    for (list, file, own) in [
        ("MAIN", "main", COMMANDS),
        ("APPROVAL", "approval", APPROVAL_COMMANDS),
    ] {
        let known = between(&hook, &format!("const {list} = {{\n"), "\n\t};");
        let known = known.lines().filter_map(|line| {
            let (name, _) = line.strip_prefix("\t\t")?.split_once(": (body) =>")?;
            Some(name.to_owned())
        });
        assert_eq!(sorted(known.collect()), names(own), "{list} in hook.js");
        let capability: Value =
            serde_json::from_str(&read(&format!("capabilities/{file}.json"))).unwrap();
        let granted = capability["permissions"].as_array().unwrap().iter();
        let granted = granted.flat_map(|name| permissions.remove(name.as_str().unwrap()).unwrap());
        assert_eq!(sorted(granted.collect()), names(own), "{file}.json");
    }
    assert!(
        permissions.is_empty(),
        "{permissions:?} are granted to no window"
    );
}

/// Arguments that suit every command.
fn arguments() -> Value {
    json!({
        "mode": "hub", "channel": "__CHANNEL__:7", "kind": "send", "id": ITEM,
        "message": ITEM, "link": 1, "host": "a.example", "flow": ITEM,
        "ids": [], "operation": "status", "before": null, "body": null, "after": null,
        "serial": 1, "action": "go", "typed": {}, "checks": {},
    })
}

// Every Tauri app registers these for itself.
const PLUGIN_COMMANDS: [&str; 4] = [
    "plugin:app|version",
    "plugin:event|listen",
    "plugin:webview|create_webview_window",
    "plugin:window|close",
];

/// The permission layer refuses a call before any command or argument is looked at.
#[track_caller]
fn assert_not_permitted(answer: Result<Value, Value>) {
    let refusal = answer.unwrap_err();
    assert!(
        refusal
            .as_str()
            .is_some_and(|text| text.contains("not allowed")),
        "{refusal}"
    );
}

fn ask(window: &WebviewWindow<MockRuntime>, command: &str, body: Value) -> Result<Value, Value> {
    invoke(window, &window_security::main_origin(), command, body)
}

fn state(window: &WebviewWindow<MockRuntime>) -> Value {
    ask(window, "shell_state", json!({})).unwrap()
}

fn shown(mode: Value, hub: &str, code: Value) -> Value {
    json!({"mode": mode, "hub": hub, "code": code, "device": "none"})
}

/// Nothing is chosen and nothing runs.
fn untouched() -> Value {
    shown(Value::Null, "off", Value::Null)
}

#[track_caller]
fn until(window: &WebviewWindow<MockRuntime>, expected: &Value) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while state(window) != *expected {
        assert!(Instant::now() < deadline, "still {}", state(window));
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn each_window_may_load_the_address_that_it_opens_at() {
    let app = app();
    let (main, trusted) = if cfg!(windows) {
        (
            "https://tauri.localhost/",
            "https://approval.localhost/index.html",
        )
    } else {
        ("tauri://localhost", "approval://localhost/index.html")
    };
    for (window, address) in [
        (shell::open_main(app.handle()).unwrap(), main),
        (shell::open_trusted(app.handle()).unwrap(), trusted),
    ] {
        let url = window.url().unwrap();
        assert_eq!(url.as_str(), address);
        assert!(window_security::may_navigate(window.label(), &url));
    }
}

#[test]
fn the_main_window_chooses_a_mode_and_sees_what_comes_of_it() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    assert_eq!(state(&main), untouched());
    let select = |mode: &str| ask(&main, "shell_select_mode", json!({"mode": mode}));
    let watch = json!({"channel": "__CHANNEL__:7"});
    assert_eq!(ask(&main, "shell_watch", watch), Ok(untouched()));
    assert_eq!(ask(&main, "shell_retry", json!({})), Ok(untouched()));

    let failed = shown(json!("hub"), "failed", json!("DYTEST_NO_HUB"));
    // The hub may have failed by the time a command answers.
    let begun = [
        Ok(shown(json!("hub"), "starting", Value::Null)),
        Ok(failed.clone()),
    ];
    assert!(begun.contains(&select("hub")));
    until(&main, &failed);
    assert_eq!(select("hub"), Ok(failed.clone()));
    let changes = app.state::<Arc<HubHost>>().watch();
    assert!(begun.contains(&ask(&main, "shell_retry", json!({}))));
    assert!(changes.has_changed().unwrap(), "it started again");
    until(&main, &failed);

    select("connect").unwrap();
    let elsewhere = shown(json!("connect"), "off", Value::Null);
    until(&main, &elsewhere);
    assert_eq!(ask(&main, "shell_retry", json!({})), Ok(elsewhere));
}

#[test]
fn a_shell_without_a_host_answers_nothing() {
    let app = bare_app();
    let main = shell::open_main(app.handle()).unwrap();
    for &command in COMMANDS {
        // Without a host no stream runs, and ending none is no error.
        let quiet = command == "hub_events_stop";
        let answer = ask(&main, command, arguments());
        assert_eq!(answer.is_ok(), quiet, "{command}");
    }
    assert_eq!(app.webview_windows().len(), 1);
}

#[test]
fn remote_request_origin_cannot_use_the_main_capability() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    for &command in COMMANDS {
        let answer = invoke(&main, "https://untrusted.invalid", command, arguments());
        assert_not_permitted(answer);
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn local_origin_does_not_grant_an_unlisted_window_a_capability() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let other = WebviewWindowBuilder::new(&app, "other", WebviewUrl::App("index.html".into()))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for &command in COMMANDS.iter().chain(APPROVAL_COMMANDS) {
        assert_not_permitted(ask(&other, command, arguments()));
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn approval_window_has_no_commands_but_its_own_two() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let approval = shell::open_trusted(app.handle()).unwrap();
    for origin in [
        window_security::trusted_origin(),
        window_security::main_origin(),
    ] {
        for &command in COMMANDS
            .iter()
            .chain(&["approve", "confirm", "open_trusted"])
            .chain(&PLUGIN_COMMANDS)
        {
            assert_not_permitted(invoke(&approval, &origin, command, arguments()));
        }
    }
    assert_eq!(state(&main), untouched());
}

/// What a panel of these tests saw.
#[derive(Clone, Default)]
struct Seen {
    presses: Arc<Mutex<Vec<String>>>,
    closed: Arc<AtomicUsize>,
}

struct Sample {
    seen: Seen,
    /// The name of its hidden field.
    asks: &'static str,
    next: Option<Next>,
    /// Holds a press back until it is told to go on.
    held: Option<oneshot::Receiver<()>>,
    /// Says that its first form is asked for, and holds that back until it is told to go on.
    slow: Cell<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}

impl Sample {
    fn new(seen: &Seen) -> Box<Self> {
        Box::new(Self {
            seen: seen.clone(),
            asks: "pin",
            next: None,
            held: None,
            slow: Cell::default(),
        })
    }
}

impl Panel for Sample {
    fn form(&self) -> Form {
        if let Some((asked, slow)) = self.slow.take() {
            let _ = asked.send(());
            let _ = slow.recv();
        }
        Form {
            title: "Sample",
            blocks: vec![Block::Secret {
                name: self.asks,
                label: "PIN",
                hint: None,
                digits: true,
                max: 6,
            }],
            problem: None,
            buttons: vec![Button {
                action: "go",
                label: "Go on",
                style: Style::Main,
                enabled: true,
            }],
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        let typed = press.typed[self.asks].to_string();
        self.seen.presses.lock().unwrap().push(typed);
        Box::pin(async {
            if let Some(held) = self.held.take() {
                let _ = held.await;
            }
            self.next.take().unwrap_or(Next::Again)
        })
    }

    fn closed(&mut self) {
        self.seen.closed.fetch_add(1, Ordering::SeqCst);
    }
}

fn within(what: &str, holds: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !holds() {
        assert!(Instant::now() < deadline, "{what}");
        thread::sleep(Duration::from_millis(5));
    }
}

/// Opens a panel and answers its window and its number.
fn open(app: &App<MockRuntime>, panel: Box<dyn Panel>) -> (WebviewWindow<MockRuntime>, u64) {
    let desk = app.state::<Desk>();
    let before = desk.shown().map_or(0, |(serial, _)| serial);
    shell::open_panel(app.handle(), panel).unwrap();
    within("the panel opens", || {
        desk.shown().is_some_and(|(serial, _)| serial > before)
            && app
                .get_webview_window(window_security::TRUSTED_LABEL)
                .is_some()
    });
    let window = app
        .get_webview_window(window_security::TRUSTED_LABEL)
        .unwrap();
    (window, desk.shown().unwrap().0)
}

fn go(serial: u64) -> Value {
    json!({"serial": serial, "action": "go", "typed": {"pin": "123456"}, "checks": {}})
}

fn from_approval(
    window: &WebviewWindow<MockRuntime>,
    command: &str,
    body: Value,
) -> Result<Value, Value> {
    invoke(window, &window_security::trusted_origin(), command, body)
}

#[test]
fn a_panel_opens_the_one_approval_window_and_the_next_one_reuses_it() {
    let app = app();
    shell::open_main(app.handle()).unwrap();
    let (first, second) = (Seen::default(), Seen::default());
    let (window, serial) = open(&app, Sample::new(&first));
    assert_eq!(window.label(), window_security::TRUSTED_LABEL);
    assert_eq!(app.webview_windows().len(), 2);
    let (window, next) = open(&app, Sample::new(&second));
    assert_eq!(app.webview_windows().len(), 2);
    assert_eq!(first.closed.load(Ordering::SeqCst), 1);
    assert_eq!(second.closed.load(Ordering::SeqCst), 0);
    // What was meant for the form that was there before reaches neither panel. The second one takes
    // a press only after the page has had it on show for a second.
    let press = |serial| from_approval(&window, "panel_press", go(serial));
    assert_eq!(press(serial), Err(json!("PANEL_CHANGED")));
    assert_eq!(press(next), Err(json!("PANEL_TOO_SOON")));
    let shown = Instant::now();
    let page = app.state::<Desk>().page("/review.json", &Clock::system());
    let (_, form) = page.unwrap();
    let form: Value = serde_json::from_slice(&form).unwrap();
    assert_eq!(form["replaced"], true);
    assert!(first.presses.lock().unwrap().is_empty());
    assert!(second.presses.lock().unwrap().is_empty());
    within("the second form takes a press", || {
        press(next) == Ok(Value::Null)
    });
    assert!(shown.elapsed() >= Duration::from_secs(1));
    assert_eq!(*second.presses.lock().unwrap(), ["123456"]);
}

#[test]
fn a_press_counts_once_and_only_as_the_form_allows_it() {
    let app = app();
    let seen = Seen::default();
    let (window, serial) = open(&app, Sample::new(&seen));
    for (body, refusal) in [
        (
            json!({"serial": serial, "action": "approve", "typed": {}, "checks": {}}),
            "PANEL_ACTION_REFUSED",
        ),
        (
            json!({"serial": serial, "action": "go", "typed": {"other": "1"}, "checks": {}}),
            "PANEL_INPUT_REFUSED",
        ),
        (
            json!({"serial": serial, "action": "go", "typed": {"pin": "1234567"}, "checks": {}}),
            "PANEL_INPUT_REFUSED",
        ),
        (
            json!({"serial": serial, "action": "go", "typed": {}, "checks": {"read": true}}),
            "PANEL_INPUT_REFUSED",
        ),
    ] {
        assert_eq!(
            from_approval(&window, "panel_press", body),
            Err(json!(refusal))
        );
    }
    for body in [
        json!({}),
        json!({"serial": -1, "action": "go", "typed": {}, "checks": {}}),
        json!({"serial": "1", "action": "go", "typed": {}, "checks": {}}),
        json!({"serial": serial, "action": ["go"], "typed": {}, "checks": {}}),
        json!({"serial": serial, "action": "go", "typed": {"pin": 123_456}, "checks": {}}),
        json!({"serial": serial, "action": "go", "typed": ["123456"], "checks": {}}),
        json!({"serial": serial, "action": "go", "typed": {}, "checks": {"read": "true"}}),
        json!({"serial": serial, "action": "go", "typed": {}}),
    ] {
        let refusal = from_approval(&window, "panel_press", body).unwrap_err();
        // What was typed is never part of an error.
        assert!(
            refusal
                .as_str()
                .is_some_and(|text| text.starts_with("invalid args") && !text.contains("123456")),
            "{refusal}"
        );
    }
    assert!(seen.presses.lock().unwrap().is_empty());
    assert_eq!(
        from_approval(&window, "panel_press", go(serial)),
        Ok(Value::Null)
    );
    // The same message again, as a second transport might bring it.
    assert_eq!(
        from_approval(&window, "panel_press", go(serial)),
        Err(json!("PANEL_CHANGED"))
    );
    assert_eq!(seen.presses.lock().unwrap().len(), 1);
}

#[test]
fn closing_during_a_press_ends_it_and_a_review_never_interrupts_one() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    app.manage(SendSource::new(|| Some(Arc::new(BaseHub::default()))));
    let seen = Seen::default();
    let mut panel = Sample::new(&seen);
    let (_release, held) = oneshot::channel();
    panel.held = Some(held);
    let (window, serial) = open(&app, panel);
    let pressing = {
        let window = window.clone();
        thread::spawn(move || from_approval(&window, "panel_press", go(serial)))
    };
    within("the press runs", || {
        !seen.presses.lock().unwrap().is_empty()
    });
    assert_eq!(
        from_approval(&window, "panel_press", go(serial)),
        Err(json!("PANEL_BUSY"))
    );
    assert_eq!(review(&main, ITEM), Err(json!("PANEL_BUSY")));
    assert_eq!(seen.closed.load(Ordering::SeqCst), 0);
    assert_eq!(
        from_approval(&window, "panel_close", json!({"serial": serial + 1})),
        Err(json!("PANEL_CHANGED"))
    );
    assert_eq!(
        from_approval(&window, "panel_close", json!({"serial": serial})),
        Ok(Value::Null)
    );
    assert_eq!(pressing.join().unwrap(), Err(json!("PANEL_CLOSED")));
    assert_eq!(seen.closed.load(Ordering::SeqCst), 1);
    assert!(app.state::<Desk>().shown().is_none());
}

#[test]
fn no_request_takes_the_window_from_a_running_press() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let (seen, late) = (Seen::default(), Seen::default());
    let opens = {
        let (app, late) = (app.handle().clone(), late.clone());
        move || shell::open_panel(&app, Sample::new(&late))
    };
    app.manage(shell::ForgetDoor::new(opens.clone()));
    app.manage(shell::PairingDoor::new(opens.clone(), || false));
    let removes = opens.clone();
    app.manage(RemovalDoor::new(move |_| {
        let opened = removes();
        async move { opened }
    }));
    app.manage(Door::new(move |_| {
        let opened = opens();
        async move { opened }
    }));
    let mut panel = Sample::new(&seen);
    let (release, held) = oneshot::channel();
    panel.held = Some(held);
    let (window, serial) = open(&app, panel);
    let pressing = thread::spawn(move || from_approval(&window, "panel_press", go(serial)));
    within("the press runs", || {
        !seen.presses.lock().unwrap().is_empty()
    });
    let requests = [
        (
            "admin_open",
            json!({"kind": "account.disconnect", "ids": [ITEM]}),
        ),
        ("device_removal_open", json!({"id": ITEM})),
        ("shell_forget", json!({})),
        ("shell_open_pairing", json!({})),
    ];
    for (command, body) in &requests {
        let refused = ask(&main, command, body.clone());
        assert_eq!(refused, Err(json!("PANEL_BUSY")), "{command}");
    }
    assert_eq!(
        shell::open_panel_if_free(app.handle(), Sample::new(&late)),
        Err("APPROVAL_WINDOW_BUSY")
    );
    assert_eq!(seen.closed.load(Ordering::SeqCst), 0);
    assert_eq!(late.closed.load(Ordering::SeqCst), 5);
    release.send(()).unwrap();
    assert_eq!(pressing.join().unwrap(), Ok(Value::Null));
    for (command, body) in requests {
        assert!(ask(&main, command, body).is_ok(), "{command}");
    }
}

#[test]
fn a_form_that_asks_for_a_key_keeps_the_window_until_it_ends() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    app.manage(SendSource::new(|| Some(Arc::new(BaseHub::default()))));
    let (seen, late) = (Seen::default(), Seen::default());
    let opens = {
        let (app, late) = (app.handle().clone(), late.clone());
        move || shell::open_panel(&app, Sample::new(&late))
    };
    app.manage(shell::ForgetDoor::new(opens.clone()));
    app.manage(shell::PairingDoor::new(opens, || false));
    let mut panel = Sample::new(&seen);
    panel.asks = "key";
    panel.next = Some(Next::Open(Sample::new(&late)));
    let (window, serial) = open(&app, panel);
    let requests = || {
        [
            ask(&main, "shell_forget", json!({})),
            ask(&main, "shell_open_pairing", json!({})),
            review(&main, ITEM),
        ]
    };
    for refused in requests() {
        assert_eq!(refused, Err(json!("PANEL_BUSY")));
    }
    assert_eq!(late.closed.load(Ordering::SeqCst), 2);
    assert_eq!(seen.closed.load(Ordering::SeqCst), 0);
    assert_eq!(app.state::<Desk>().shown().unwrap().0, serial);
    let key = json!({"serial": serial, "action": "go", "typed": {"key": "123456"}, "checks": {}});
    assert_eq!(from_approval(&window, "panel_press", key), Ok(Value::Null));
    for opened in requests() {
        assert!(opened.is_ok(), "{opened:?}");
    }
}

#[test]
fn the_main_window_finds_no_secret_whatever_it_asks() {
    let app = app();
    app.manage(HubApi::default());
    let main = shell::open_main(app.handle()).unwrap();
    let seen = Seen::default();
    let mut panel = Sample::new(&seen);
    let (release, held) = oneshot::channel();
    panel.held = Some(held);
    let (window, serial) = open(&app, panel);
    let listen = |when: &str| {
        for &command in COMMANDS {
            let heard = format!("{:?}", ask(&main, command, arguments()));
            assert!(!heard.contains("123456"), "{when}, {command}: {heard}");
        }
        for &command in APPROVAL_COMMANDS.iter().chain(&PLUGIN_COMMANDS) {
            assert_not_permitted(ask(&main, command, go(serial)));
        }
    };
    let pressing = thread::spawn(move || from_approval(&window, "panel_press", go(serial)));
    within("the press runs", || {
        !seen.presses.lock().unwrap().is_empty()
    });
    listen("while it is sent");
    release.send(()).unwrap();
    assert_eq!(pressing.join().unwrap(), Ok(Value::Null));
    listen("afterwards");
    assert_eq!(*seen.presses.lock().unwrap(), ["123456"]);
}

#[test]
fn only_the_approval_document_in_its_own_window_presses() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let seen = Seen::default();
    let (window, serial) = open(&app, Sample::new(&seen));
    let other = WebviewWindowBuilder::new(&app, "other", WebviewUrl::App("index.html".into()))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for command in ["panel_press", "panel_close"] {
        for origin in [
            window_security::main_origin(),
            window_security::trusted_origin(),
        ] {
            assert_not_permitted(invoke(&main, &origin, command, go(serial)));
            assert_not_permitted(invoke(&other, &origin, command, go(serial)));
        }
        for origin in [
            "https://untrusted.invalid",
            "https://approval.localhost.invalid",
        ] {
            assert_not_permitted(invoke(&window, origin, command, go(serial)));
        }
    }
    assert!(seen.presses.lock().unwrap().is_empty());
    assert_eq!(seen.closed.load(Ordering::SeqCst), 0);
}

#[test]
fn approval_label_does_not_authorize_a_different_local_document() {
    let app = app();
    let approval =
        WebviewWindowBuilder::new(&app, "approval", WebviewUrl::App("index.html".into()))
            .use_https_scheme(true)
            .build()
            .unwrap();
    let seen = Seen::default();
    let serial = app.state::<Desk>().open(Sample::new(&seen));
    for command in ["panel_press", "panel_close"] {
        assert_eq!(
            invoke(
                &approval,
                &window_security::main_origin(),
                command,
                go(serial)
            ),
            Err(json!("PANEL_FORBIDDEN"))
        );
    }
    assert!(seen.presses.lock().unwrap().is_empty());
    assert!(app.state::<Desk>().shown().is_some());
}

const ITEM: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";

/// A hub with the shared base review and nothing else.
#[derive(Default)]
struct BaseHub {
    asked: AtomicUsize,
    failure: Option<&'static str>,
    /// The review's state, once it isn't the shared one any more.
    state: Mutex<Option<&'static str>>,
}

impl SendHub for BaseHub {
    fn parties(&self) -> Answer<'_, Parties> {
        Box::pin(async {
            Ok(Parties {
                hub: "a".repeat(64),
                device: "01JAZ3W3B6Q8M2V0G5T9K4X7RJ".into(),
                epoch: 1,
            })
        })
    }

    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        _: Option<Zeroizing<Vec<u8>>>,
    ) -> Answer<'a, Vec<u8>> {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../spec/vectors/device-api/cases.json"
        ))
        .unwrap();
        let mut answer = match (route, id) {
            ("status", None) => json!({
                "deviceId": "01JAZ3W3B6Q8M2V0G5T9K4X7RJ", "epoch": 1, "confirmed": true,
                "capabilities": ["read", "approve"], "testUpstreams": false
            }),
            ("send-review", Some(_)) => vectors["cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|case| case["id"] == "SendReview-base")
                .unwrap()["value"]
                .clone(),
            _ => json!({"mode": "sidecar", "scheduler": "running", "syncPaused": false}),
        };
        if let ("send-review", Some(state)) = (route, *self.state.lock().unwrap()) {
            answer["state"] = json!(state);
        }
        self.asked.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            match self.failure {
                Some(code) => Err(Failure {
                    code,
                    may_have_applied: false,
                }),
                None => Ok(serde_json::to_vec(&answer).unwrap()),
            }
        })
    }

    fn sign(&self, _: SendStatement) -> Result<Signed, Failure> {
        panic!("DYTEST nothing is approved here")
    }

    fn follow(&self, _: &str) -> Box<dyn Changes> {
        Box::new(Heard(false))
    }
}

/// Events begin at once, and none follows.
struct Heard(bool);
impl Changes for Heard {
    fn next(&mut self) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            if std::mem::replace(&mut self.0, true) {
                std::future::pending().await
            }
        })
    }
}

fn review(main: &WebviewWindow<MockRuntime>, id: &str) -> Result<Value, Value> {
    let body = json!({"kind": "send", "id": id});
    invoke(main, &window_security::main_origin(), "review_open", body)
}

#[test]
fn the_main_window_opens_a_review_and_learns_only_whether_it_is_open() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    assert_eq!(review(&main, ITEM), Err(json!("HUB_NOT_READY")));
    assert_eq!(app.webview_windows().len(), 1);

    let hub = Arc::new(BaseHub::default());
    let source = hub.clone();
    app.manage(SendSource::new(move || Some(source.clone())));
    for id in [
        "",
        "../status",
        "01JAZ3W3B6Q8M2V0G5T9K4X7R",
        "01JAZ3W3B6Q8M2V0G5T9K4X7RCC",
        "81JAZ3W3B6Q8M2V0G5T9K4X7RC",
        "01jaz3w3b6q8m2v0g5t9k4x7rc",
        "01JAZ3W3B6Q8M2V0G5T9K4X7RI",
    ] {
        assert_eq!(review(&main, id), Err(json!("REVIEW_ID_INVALID")), "{id}");
    }
    for body in [
        json!({"id": ITEM}),
        json!({"kind": "send"}),
        json!({"kind": "Send", "id": ITEM}),
        json!({"kind": "admin", "id": ITEM}),
        json!({"kind": "send", "id": [ITEM]}),
    ] {
        let origin = window_security::main_origin();
        let refusal = invoke(&main, &origin, "review_open", body).unwrap_err();
        assert!(
            refusal
                .as_str()
                .is_some_and(|text| text.starts_with("invalid args")),
            "{refusal}"
        );
    }
    assert_eq!(hub.asked.load(Ordering::SeqCst), 0);
    assert_eq!(app.webview_windows().len(), 1);

    assert_eq!(review(&main, ITEM), Ok(json!("opened")));
    let desk = app.state::<Desk>();
    let (first, form) = desk.shown().unwrap();
    assert_eq!(form.review().unwrap().snapshot().outbox(), ITEM);
    assert_eq!(app.webview_windows().len(), 2);

    // The hub's answer about another item is refused in the window, by its code here.
    let other = "01JAZ3W3B6Q8M2V0G5T9K4X7RD";
    assert_eq!(review(&main, other), Err(json!("REVIEW_ITEM_MISMATCH")));
    let (second, form) = desk.shown().unwrap();
    assert!(second > first && form.review().is_none());
    assert_eq!(form.title, "This message can't be shown");
}

#[test]
fn a_review_that_cannot_be_read_says_why_in_the_window() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    app.manage(SendSource::new(|| {
        Some(Arc::new(BaseHub {
            failure: Some("FORBIDDEN"),
            ..BaseHub::default()
        }))
    }));
    assert_eq!(review(&main, ITEM), Err(json!("REVIEW_NOT_PERMITTED")));
    let (_, form) = app.state::<Desk>().shown().unwrap();
    assert_eq!(form.title, "This message can't be shown");
}

/// Another panel is on its way into the window. Whatever else wants to open there waits until the
/// answer is called.
fn hold(app: &App<MockRuntime>) -> impl FnOnce() {
    let (asked, holds) = mpsc::channel();
    let (release, slow) = mpsc::channel();
    let panel = Sample::new(&Seen::default());
    panel.slow.set(Some((asked, slow)));
    let app = app.handle().clone();
    let opening = thread::spawn(move || shell::open_panel(&app, panel));
    holds.recv().unwrap();
    move || {
        release.send(()).unwrap();
        opening.join().unwrap().unwrap();
    }
}

#[test]
fn an_earlier_review_never_takes_the_place_of_the_one_that_was_asked_for_last() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let hub = Arc::new(BaseHub::default());
    let source = hub.clone();
    app.manage(SendSource::new(move || Some(source.clone())));
    let go_on = hold(&app);
    // Both are read, one after the other, and then wait for the same window.
    let [earlier, last] = [3, 6].map(|asked| {
        let main = main.clone();
        let opening = thread::spawn(move || review(&main, ITEM));
        within("the review is read", || {
            hub.asked.load(Ordering::SeqCst) == asked
        });
        opening
    });
    go_on();
    assert_eq!(earlier.join().unwrap(), Err(json!("REVIEW_REPLACED")));
    assert_eq!(last.join().unwrap(), Ok(json!("opened")));
    let (_, form) = app.state::<Desk>().shown().unwrap();
    assert_eq!(form.review().unwrap().snapshot().outbox(), ITEM);
}

#[test]
fn a_review_that_changed_before_its_window_was_there_is_shown_as_it_is_now() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let hub = Arc::new(BaseHub::default());
    let source = hub.clone();
    app.manage(SendSource::new(move || Some(source.clone())));
    let go_on = hold(&app);
    let opening = thread::spawn(move || review(&main, ITEM));
    within("the review is read", || {
        hub.asked.load(Ordering::SeqCst) == 3
    });
    *hub.state.lock().unwrap() = Some("CANCELLED");
    go_on();
    assert_eq!(opening.join().unwrap(), Ok(json!("opened")));
    let desk = app.state::<Desk>();
    within("the later state is on show", || {
        desk.shown().is_some_and(|(_, form)| {
            let review = form.review();
            review.is_some_and(|review| review.state() == "CANCELLED")
        })
    });
    assert!(!desk.shown().unwrap().1.buttons[0].enabled);
}

#[test]
fn the_main_window_asks_for_the_pairing_and_learns_only_the_shells_state() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let open = || ask(&main, "shell_open_pairing", json!({}));
    assert_eq!(open(), Err(json!("PAIR_UNAVAILABLE")));

    let answers = Mutex::new(vec![Err("PAIR_HUB_MODE"), Ok(())]);
    let open_it = move || answers.lock().unwrap().pop().unwrap();
    app.manage(shell::PairingDoor::new(open_it, || true));
    let mut waiting = untouched();
    waiting["device"] = json!("unconfirmed");
    assert_eq!(open(), Ok(waiting));
    assert_eq!(open(), Err(json!("PAIR_HUB_MODE")));
}

/// The app with a door that notes what came through and answers `answer`.
fn with_door(answer: Result<(), &'static str>) -> (App<MockRuntime>, Arc<Mutex<Vec<Value>>>) {
    let (app, asked) = (app(), Arc::new(Mutex::new(Vec::new())));
    let notes = asked.clone();
    app.manage(Door::new(move |asked: Asked| {
        notes.lock().unwrap().push(asked.request());
        async move { answer }
    }));
    (app, asked)
}

fn admin_open(window: &WebviewWindow<MockRuntime>, body: Value) -> Result<Value, Value> {
    ask(window, "admin_open", body)
}

#[test]
fn an_operation_is_asked_for_by_kind_and_ids_and_the_page_learns_only_that_it_opened() {
    let (app, asked) = with_door(Ok(()));
    let main = shell::open_main(app.handle()).unwrap();
    let requests = [
        json!({"kind": "account.disconnect", "ids": [ITEM]}),
        json!({"kind": "pair-confirm", "ids": [ITEM], "preset": "desktop"}),
    ];
    for request in &requests {
        assert_eq!(admin_open(&main, request.clone()).unwrap(), json!("opened"));
    }
    assert_eq!(*asked.lock().unwrap(), requests);
    asked.lock().unwrap().clear();
    for (kind, ids, member, value) in [
        (
            "access.bind-address-add",
            json!([]),
            "address",
            json!("192.168.1.20:7443"),
        ),
        (
            "access.advertised-addresses-set",
            json!([]),
            "addresses",
            json!(["192.168.1.20:7443"]),
        ),
        (
            "security.device-capabilities",
            json!([ITEM]),
            "capabilities",
            json!(["read", "approve"]),
        ),
        (
            "data.export",
            json!([ITEM]),
            "recipient",
            json!(format!("age1{}", "q".repeat(58))),
        ),
    ] {
        let named = json!({"kind": kind, "ids": ids});
        let mut filled = named.clone();
        filled[member] = value;
        assert_eq!(admin_open(&main, filled).unwrap(), json!("opened"));
        let noted = asked.lock().unwrap().pop();
        assert_eq!(noted, Some(named), "the page can't fill it in");
    }

    let (app, _) = with_door(Err("FORBIDDEN"));
    let main = shell::open_main(app.handle()).unwrap();
    let refused = admin_open(&main, requests[0].clone());
    assert_eq!(refused.unwrap_err(), json!("FORBIDDEN"));
}

/// Holds a request until the test lets it go. One that should have been refused gives up here, so its
/// test fails instead of waiting forever.
async fn held(mut finishes: watch::Receiver<bool>) -> Result<(), &'static str> {
    let finished = finishes.wait_for(|finished| *finished);
    match tokio::time::timeout(Duration::from_secs(20), finished).await {
        Ok(Ok(_)) => Ok(()),
        _ => Err("DYTEST_HELD_TOO_LONG"),
    }
}

#[test]
fn one_request_is_taken_at_a_time() {
    let app = app();
    let (begun, begins) = mpsc::channel();
    let (finish, finishes) = watch::channel(false);
    app.manage(Door::new(move |_| {
        begun.send(()).unwrap();
        held(finishes.clone())
    }));
    let main = shell::open_main(app.handle()).unwrap();
    let request = json!({"kind": "account.disconnect", "ids": [ITEM]});
    let first = thread::spawn({
        let (main, request) = (main.clone(), request.clone());
        move || admin_open(&main, request)
    });
    begins.recv_timeout(Duration::from_secs(20)).unwrap();
    let refusal = admin_open(&main, request.clone()).unwrap_err();
    assert_eq!(refusal, json!("OPERATION_BUSY"));
    finish.send(true).unwrap();
    assert_eq!(first.join().unwrap().unwrap(), json!("opened"));
    assert_eq!(admin_open(&main, request).unwrap(), json!("opened"));
}

#[test]
fn a_form_for_slacks_tokens_is_asked_for_by_its_connection_and_the_page_never_gets_a_token() {
    let app = app();
    let (begun, begins) = mpsc::channel();
    let (finish, finishes) = watch::channel(false);
    let door = Door::new(|_| async { Ok(()) }).with_slack_tokens(move |flow: String| {
        begun.send(flow).unwrap();
        held(finishes.clone())
    });
    app.manage(door);
    let main = shell::open_main(app.handle()).unwrap();
    let tokens = |body: Value| ask(&main, "slack_tokens_open", body);
    for flow in [
        json!(""),
        json!("01jaz3w3b6q8m2v0g5t9k4x7rc"),
        json!("../../admin"),
        json!(format!("{ITEM}\n")),
    ] {
        assert_eq!(
            tokens(json!({ "flow": flow })),
            Err(json!("SLACK_FLOW_INVALID"))
        );
    }

    let first = thread::spawn({
        let main = main.clone();
        move || ask(&main, "slack_tokens_open", json!({ "flow": ITEM }))
    });
    assert_eq!(begins.recv_timeout(Duration::from_secs(20)).unwrap(), ITEM);
    let request = json!({"kind": "account.disconnect", "ids": [ITEM]});
    assert_eq!(
        tokens(json!({ "flow": ITEM })),
        Err(json!("OPERATION_BUSY"))
    );
    assert_eq!(
        admin_open(&main, request.clone()),
        Err(json!("OPERATION_BUSY"))
    );
    finish.send(true).unwrap();
    assert_eq!(first.join().unwrap(), Ok(json!("opened")));
    assert_eq!(admin_open(&main, request), Ok(json!("opened")));
    assert!(begins.try_recv().is_err());
}

#[test]
fn other_kinds_and_ids_never_reach_the_hub() {
    let (app, asked) = with_door(Ok(()));
    let main = shell::open_main(app.handle()).unwrap();
    for (code, body) in [
        (
            "KIND_REFUSED",
            json!({"kind": "agent-session", "ids": [ITEM]}),
        ),
        (
            "KIND_REFUSED",
            json!({"kind": "tool.shell-unsafe", "ids": [ITEM]}),
        ),
        (
            "KIND_REFUSED",
            json!({"kind": "ai.credential-set", "ids": [ITEM]}),
        ),
        ("KIND_REFUSED", json!({"kind": "", "ids": []})),
        // The page has a command of its own for it, which also fetches the backup.
        ("KIND_REFUSED", json!({"kind": "data.backup", "ids": []})),
        (
            "REQUEST_INVALID",
            json!({"kind": "account.disconnect", "ids": []}),
        ),
        (
            "REQUEST_INVALID",
            json!({"kind": "account.disconnect", "ids": ["../admin"]}),
        ),
        (
            "REQUEST_INVALID",
            json!({"kind": "account.disconnect", "ids": [ITEM, ITEM]}),
        ),
        (
            "REQUEST_INVALID",
            json!({"kind": "data.backup", "ids": [ITEM]}),
        ),
        (
            "REQUEST_INVALID",
            json!({"kind": "pair-confirm", "ids": [ITEM]}),
        ),
        (
            "REQUEST_INVALID",
            json!({"kind": "pair-confirm", "ids": [ITEM], "preset": "admin"}),
        ),
        (
            "REQUEST_INVALID",
            json!({"kind": "account.disconnect", "ids": [ITEM], "preset": "desktop"}),
        ),
    ] {
        let refusal = admin_open(&main, body.clone()).unwrap_err();
        assert_eq!(refusal, json!(format!("OPERATION_{code}")), "{body}");
    }
    for (argument, body) in [
        ("kind", json!({"ids": []})),
        ("kind", json!({"kind": 1, "ids": []})),
        ("ids", json!({"kind": "data.backup"})),
        ("ids", json!({"kind": "data.backup", "ids": ITEM})),
        ("ids", json!({"kind": "account.disconnect", "ids": [1]})),
        (
            "preset",
            json!({"kind": "data.backup", "ids": [], "preset": 1}),
        ),
    ] {
        let refusal = admin_open(&main, body).unwrap_err();
        assert!(
            refusal
                .as_str()
                .is_some_and(|text| text.starts_with(&format!("invalid args `{argument}`"))),
            "{refusal}"
        );
    }
    assert!(asked.lock().unwrap().is_empty());
}

/// Notes what the page asked of the app's backups, unless it has a refusal to give.
struct SomeBackups {
    now: Mutex<Snapshot>,
    changed: watch::Sender<()>,
    calls: Mutex<Vec<&'static str>>,
    refusal: Mutex<Option<&'static str>>,
}

impl SomeBackups {
    fn take(&self, call: &'static str) -> Result<(), &'static str> {
        self.calls.lock().unwrap().push(call);
        self.refusal.lock().unwrap().map_or(Ok(()), Err)
    }
}

impl Backups for SomeBackups {
    fn snapshot(&self) -> Snapshot {
        *self.now.lock().unwrap()
    }
    fn changes(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }
    fn start(self: Arc<Self>) -> onboarding::Work {
        let taken = self.take("start");
        Box::pin(async move { taken })
    }
    fn choose_again(&self) -> Result<(), &'static str> {
        self.take("choose")
    }
    fn stop(&self) {
        let _ = self.take("stop");
    }
}

#[test]
fn the_page_asks_for_a_backup_and_learns_only_how_far_it_is() {
    let mut context: Context<MockRuntime> = tauri::generate_context!();
    context.config_mut().identifier = "com.draftyak.tests.backup".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    let (sender, announced) = mpsc::channel();
    let builder = mock_builder().channel_interceptor(move |_, _, _, _| sender.send(()).is_ok());
    let app = shell::configure(builder, isolation).build(context).unwrap();
    let mut now = Snapshot {
        step: "idle",
        percent: None,
        silent: false,
        code: None,
        last: Some(1_766_961_234_567),
    };
    let backups = Arc::new(SomeBackups {
        now: Mutex::new(now),
        changed: watch::Sender::new(()),
        calls: Mutex::default(),
        refusal: Mutex::default(),
    });
    app.manage(backups.clone() as Arc<dyn Backups>);
    let main = shell::open_main(app.handle()).unwrap();

    let idle = json!({
        "step": "idle", "percent": null, "silent": false, "code": null, "last": 1_766_961_234_567_i64,
    });
    let watch = json!({"channel": "__CHANNEL__:7"});
    assert_eq!(ask(&main, "backup_watch", watch), Ok(idle.clone()));
    for command in [
        "backup_state",
        "backup_start",
        "backup_choose",
        "backup_stop",
    ] {
        assert_eq!(
            ask(&main, command, json!({})),
            Ok(idle.clone()),
            "{command}"
        );
    }
    assert_eq!(*backups.calls.lock().unwrap(), ["start", "choose", "stop"]);
    assert!(announced.try_recv().is_err(), "nothing has changed");

    (now.step, now.percent, now.silent) = ("saving", Some(40), true);
    *backups.now.lock().unwrap() = now;
    backups.changed.send_replace(());
    announced.recv_timeout(Duration::from_secs(20)).unwrap();
    let saving = json!({
        "step": "saving", "percent": 40, "silent": true, "code": null, "last": 1_766_961_234_567_i64,
    });
    assert_eq!(ask(&main, "backup_state", json!({})), Ok(saving));

    *backups.refusal.lock().unwrap() = Some("BACKUP_BUSY");
    for command in ["backup_start", "backup_choose"] {
        assert_eq!(ask(&main, command, json!({})), Err(json!("BACKUP_BUSY")));
    }
}

#[test]
fn nothing_opens_before_the_app_can_reach_a_hub() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let request = json!({"kind": "account.disconnect", "ids": [ITEM]});
    assert_eq!(admin_open(&main, request), Err(json!("HUB_NOT_READY")));
    let tokens = || ask(&main, "slack_tokens_open", json!({ "flow": ITEM }));
    assert_eq!(tokens(), Err(json!("HUB_NOT_READY")));
    app.manage(Door::new(|_| async { Ok(()) }));
    assert_eq!(tokens(), Err(json!("HUB_NOT_READY")));
    assert_eq!(app.webview_windows().len(), 1);
}

fn removal_open(window: &WebviewWindow<MockRuntime>, body: Value) -> Result<Value, Value> {
    ask(window, "device_removal_open", body)
}

#[test]
fn a_device_is_named_by_its_id_and_the_page_learns_only_that_its_form_opened() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let (notes, answers) = (asked.clone(), Mutex::new(vec![Err("NOT_FOUND"), Ok(())]));
    let refused = removal_open(&main, json!({"id": ITEM}));
    assert_eq!(refused, Err(json!("HUB_NOT_READY")));

    app.manage(RemovalDoor::new(move |id: String| {
        notes.lock().unwrap().push(id);
        let answer = answers.lock().unwrap().pop().unwrap();
        async move { answer }
    }));
    for id in [
        "",
        "../status",
        "01JAZ3W3B6Q8M2V0G5T9K4X7R",
        "81JAZ3W3B6Q8M2V0G5T9K4X7RC",
        "01jaz3w3b6q8m2v0g5t9k4x7rc",
        "01JAZ3W3B6Q8M2V0G5T9K4X7RI",
    ] {
        let refused = removal_open(&main, json!({"id": id}));
        assert_eq!(refused, Err(json!("DEVICE_ID_INVALID")), "{id}");
    }
    for body in [json!({}), json!({"id": null}), json!({"id": [ITEM]})] {
        let refusal = removal_open(&main, body).unwrap_err();
        assert!(
            refusal
                .as_str()
                .is_some_and(|text| text.starts_with("invalid args `id`")),
            "{refusal}"
        );
    }
    assert!(asked.lock().unwrap().is_empty());

    let named = || removal_open(&main, json!({"id": ITEM}));
    assert_eq!(named(), Ok(json!("opened")));
    assert_eq!(named(), Err(json!("NOT_FOUND")));
    assert_eq!(*asked.lock().unwrap(), [ITEM, ITEM]);
}

#[test]
fn one_device_is_asked_about_at_a_time() {
    let app = app();
    let (begun, begins) = mpsc::channel();
    let (finish, finishes) = watch::channel(false);
    app.manage(RemovalDoor::new(move |_| {
        begun.send(()).unwrap();
        held(finishes.clone())
    }));
    let main = shell::open_main(app.handle()).unwrap();
    let first = thread::spawn({
        let main = main.clone();
        move || removal_open(&main, json!({"id": ITEM}))
    });
    begins.recv_timeout(Duration::from_secs(20)).unwrap();
    let refused = removal_open(&main, json!({"id": ITEM}));
    assert_eq!(refused, Err(json!("OPERATION_BUSY")));
    finish.send(true).unwrap();
    assert_eq!(first.join().unwrap(), Ok(json!("opened")));
    assert_eq!(
        removal_open(&main, json!({"id": ITEM})),
        Ok(json!("opened"))
    );
}

#[test]
fn the_page_names_a_link_of_a_mail_and_cannot_send_an_address() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let open = |body: Value| {
        invoke(&main, &window_security::main_origin(), "open_link", body)
            .unwrap_err()
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(open(arguments()), "EXTERNAL_LINK_UNKNOWN");
    for (name, value) in [
        ("message", json!("https://evil.example/")),
        ("message", json!("")),
        ("link", json!(0)),
        ("host", json!("https://evil.example/")),
        ("host", json!("evil.example/path")),
        ("host", json!("owner:secret@evil.example")),
    ] {
        let mut body = arguments();
        body[name] = value;
        assert_eq!(open(body), "EXTERNAL_LINK_INVALID", "{name}");
    }
    for (name, value) in [
        ("message", json!(1)),
        ("link", json!(-1)),
        ("link", json!("https://evil.example/")),
        ("host", Value::Null),
    ] {
        let mut body = arguments();
        body[name] = value;
        assert!(open(body).starts_with(&format!("invalid args `{name}`")));
    }
    assert_eq!(app.webview_windows().len(), 1);
}

#[test]
fn the_page_can_only_ask_for_the_forget_window() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let forget = || ask(&main, "shell_forget", json!({}));
    assert_eq!(forget(), Err(json!("HUB_FORGET_UNAVAILABLE")));
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    app.manage(shell::ForgetDoor::new(move || {
        match count.fetch_add(1, Ordering::SeqCst) {
            0 => Ok(()),
            _ => Err("HUB_NOT_PAIRED"),
        }
    }));
    assert_eq!(forget(), Ok(untouched()));
    assert_eq!(forget(), Err(json!("HUB_NOT_PAIRED")));
    assert_eq!(asked.load(Ordering::SeqCst), 2);
}

#[test]
fn quit_window_has_no_commands_on_its_own_pages() {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.quit".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    // With a registered scheme its pages count as the app's own.
    let builder =
        mock_builder().register_uri_scheme_protocol(SCHEME, |_, _| Response::new(Vec::new()));
    let app = shell::configure(builder, isolation)
        .manage(host())
        .build(context)
        .unwrap();
    let main = shell::open_main(app.handle()).unwrap();
    let page = Site::default().show(1, &Page::Stopping);
    let own = Url::parse(&page).unwrap();
    let quit = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(own))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for origin in [page, window_security::main_origin()] {
        for &command in COMMANDS
            .iter()
            .chain(APPROVAL_COMMANDS)
            .chain(&["quit", "choose"])
            .chain(&PLUGIN_COMMANDS)
        {
            assert_not_permitted(invoke(&quit, &origin, command, arguments()));
        }
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn main_label_does_not_authorize_a_different_local_document() {
    let (app, steps) = app_with_steps();
    let url: Url = format!("{}/index.html", window_security::trusted_origin())
        .parse()
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(url))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for &command in COMMANDS {
        let origin = window_security::trusted_origin();
        let refused = invoke(&main, &origin, command, arguments());
        assert_eq!(refused, Err(json!("SHELL_FORBIDDEN")), "{command}");
    }
    assert_eq!(steps.calls.lock().unwrap().len(), 0);
}

#[test]
fn the_page_can_only_ask_for_the_setup_and_learns_the_state_or_a_fixed_code() {
    let (app, steps) = app_with_steps();
    let main = shell::open_main(app.handle()).unwrap();
    let setup = || ask(&main, "shell_open_setup", json!({}));
    let restore = || ask(&main, "shell_open_restore", json!({}));
    let select = |mode: &str| ask(&main, "shell_select_mode", json!({"mode": mode}));
    assert_eq!(setup(), Ok(untouched()));
    assert_eq!(restore(), Ok(untouched()));
    select("hub").unwrap();
    assert_eq!(setup().unwrap()["mode"], "hub");
    let calls = ["setup", "restore", "hub", "setup"];
    assert_eq!(*steps.calls.lock().unwrap(), calls);

    *steps.refusal.lock().unwrap() = Some("DYTEST_REFUSED");
    let refused = Err(json!("DYTEST_REFUSED"));
    assert_eq!(setup(), refused);
    assert_eq!(restore(), refused);
    assert_eq!(select("connect"), refused);
    assert_eq!(state(&main)["mode"], "hub");
}

#[test]
fn an_app_without_a_first_run_saves_and_opens_nothing() {
    let app = bare_app();
    app.manage(host());
    let main = shell::open_main(app.handle()).unwrap();
    for command in [
        "shell_open_restore",
        "shell_open_setup",
        "shell_select_mode",
    ] {
        let answer = ask(&main, command, json!({"mode": "hub"}));
        assert_eq!(answer, Err(json!("SHELL_UNAVAILABLE")), "{command}");
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn malformed_modes_and_unknown_commands_cannot_mutate_selection() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    for body in [
        json!({}),
        json!({"mode": null}),
        json!({"mode": 1}),
        json!({"mode": "Hub"}),
        json!({"mode": "approve"}),
    ] {
        let refusal = ask(&main, "shell_select_mode", body).unwrap_err();
        assert!(
            refusal
                .as_str()
                .is_some_and(|text| text.starts_with("invalid args `mode`")),
            "{refusal}"
        );
        assert_eq!(state(&main), untouched());
    }
    for body in [json!({}), json!({"channel": 7}), json!({"channel": "7"})] {
        assert!(ask(&main, "shell_watch", body).is_err());
    }
    for command in ["unknown", "approve", "confirm", "open_trusted"]
        .into_iter()
        .chain(PLUGIN_COMMANDS)
    {
        assert_not_permitted(ask(&main, command, json!({})));
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn selection_is_fresh_for_each_application() {
    {
        let app = app();
        let main = shell::open_main(app.handle()).unwrap();
        ask(&main, "shell_select_mode", json!({"mode": "hub"})).unwrap();
        assert_eq!(state(&main)["mode"], "hub");
    }
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    assert_eq!(state(&main), untouched());
}
