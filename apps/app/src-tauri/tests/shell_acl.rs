use std::{
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use draftyak_desktop::{
    approval::{render::page::Desk, snapshot::Refusal},
    device_store::DeviceStore,
    hub_host::{HubHost, Parts, Preparation},
    quit::{
        flow::Page,
        site::{LABEL, SCHEME, Site},
    },
    shell,
    sidecar::{Policy, StartMaterialUnavailable},
    window_security,
};
use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};
use tauri::{
    App, Context, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    http::{HeaderMap, Response},
    ipc::{CallbackFn, InvokeBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder},
    webview::InvokeRequest,
};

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

fn app() -> App<MockRuntime> {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.shell".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    shell::configure(mock_builder(), isolation)
        .manage(host())
        .build(context)
        .unwrap()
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

const COMMANDS: [&str; 4] = [
    "shell_retry",
    "shell_select_mode",
    "shell_state",
    "shell_watch",
];

/// Arguments that suit every command.
fn arguments() -> Value {
    json!({"mode": "hub", "channel": "__CHANNEL__:7"})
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

    let starting = shown(json!("hub"), "starting", Value::Null);
    let failed = shown(json!("hub"), "failed", json!("DYTEST_NO_HUB"));
    assert_eq!(select("hub"), Ok(starting.clone()));
    until(&main, &failed);
    assert_eq!(select("hub"), Ok(failed.clone()));
    assert_eq!(ask(&main, "shell_retry", json!({})), Ok(starting));
    until(&main, &failed);

    select("connect").unwrap();
    let elsewhere = shown(json!("connect"), "off", Value::Null);
    until(&main, &elsewhere);
    assert_eq!(ask(&main, "shell_retry", json!({})), Ok(elsewhere));
}

#[test]
fn a_shell_without_a_host_answers_nothing() {
    let mut context: Context<MockRuntime> = tauri::generate_context!();
    context.config_mut().identifier = "com.draftyak.tests.shell".into();
    let isolation = window_security::prepare_context(&mut context).unwrap();
    let app = shell::configure(mock_builder(), isolation)
        .build(context)
        .unwrap();
    let main = shell::open_main(app.handle()).unwrap();
    for command in COMMANDS {
        assert!(ask(&main, command, arguments()).is_err(), "{command}");
    }
}

#[test]
fn remote_request_origin_cannot_use_the_main_capability() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    for command in COMMANDS {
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
    for command in COMMANDS {
        assert_not_permitted(ask(&other, command, arguments()));
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn approval_window_has_no_shell_or_native_approval_commands() {
    let app = app();
    let main = shell::open_main(app.handle()).unwrap();
    let approval = shell::open_trusted(app.handle()).unwrap();
    for origin in [
        window_security::trusted_origin(),
        window_security::main_origin(),
    ] {
        for command in COMMANDS
            .into_iter()
            .chain(["approve", "confirm", "open_trusted"])
            .chain(PLUGIN_COMMANDS)
        {
            assert_not_permitted(invoke(&approval, &origin, command, arguments()));
        }
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn a_review_opens_the_one_approval_window_and_the_next_one_reuses_it() {
    let app = app();
    shell::open_main(app.handle()).unwrap();
    let desk = app.state::<Desk>();
    for (round, refusal) in [(1, Refusal::Unavailable), (2, Refusal::ItemMismatch)] {
        let window = shell::show_review(app.handle(), Err(refusal)).unwrap();
        assert_eq!(window.label(), window_security::TRUSTED_LABEL);
        assert_eq!(app.webview_windows().len(), 2);
        assert!(desk.current().is_none());
        assert_eq!(desk.clear(), round * 2);
    }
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
        for command in COMMANDS
            .into_iter()
            .chain(["quit", "choose"])
            .chain(PLUGIN_COMMANDS)
        {
            assert_not_permitted(invoke(&quit, &origin, command, arguments()));
        }
    }
    assert_eq!(state(&main), untouched());
}

#[test]
fn main_label_does_not_authorize_a_different_local_document() {
    let app = app();
    let url: Url = format!("{}/index.html", window_security::trusted_origin())
        .parse()
        .unwrap();
    let main = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(url))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for command in COMMANDS {
        let origin = window_security::trusted_origin();
        let refused = invoke(&main, &origin, command, arguments());
        assert_eq!(refused, Err(json!("SHELL_FORBIDDEN")), "{command}");
    }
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
