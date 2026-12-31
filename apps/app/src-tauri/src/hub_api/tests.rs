//! The page's calls through the real permission layer, window check and pinned connections.
//! Synthetic hubs only.

use std::{
    collections::BTreeSet,
    sync::{
        Arc,
        mpsc::{self, Receiver},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use draftyak_transport::{device_request::PRODUCT_ROUTES, key_store::testing::TestStore};
use serde_json::{Value, json};
use tauri::{
    App, Context, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    async_runtime::block_on,
    http::HeaderMap,
    ipc::{CallbackFn, InvokeBody, InvokeResponseBody},
    test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder},
    webview::InvokeRequest,
};

use super::{
    CALLS, HUB_NOT_OPEN, HUB_TOO_MANY_CALLS, HubApi,
    catalogue::{Api, HUB_OPERATION_FORBIDDEN, OPERATIONS},
};
use crate::{
    shell,
    transport_adapter::{
        HubClient,
        tests::{
            DEVICE, PROFILE,
            hub::{Hub, HubKey},
            opened, paired,
        },
    },
    window_security::{main_origin, prepare_context, trusted_origin},
};

/// Written by the hub's own test of its route list.
const ROUTES: &str =
    include_str!("../../../../../crates/draftyak-transport/tests/fixtures/device-routes.json");
/// What the hub serves next, in the same form.
const AWAITED: &str = include_str!(
    "../../../../../crates/draftyak-transport/tests/fixtures/device-routes-awaited.json"
);
const VECTORS: [&str; 2] = [
    include_str!("../../../../../spec/vectors/device-api/cases.json"),
    include_str!("../../../../../spec/vectors/hub-runtime/routes.json"),
];
/// What the hub serves for native code alone. The page has the events by a command of their own.
const NATIVE: [&str; 16] = [
    "admin",
    "backup-file",
    "backup-part",
    "bootstrap",
    "challenge",
    "claim",
    "device-revocation",
    "events",
    "new-operation",
    "operation-review",
    "operation-secret",
    "pair-confirmation",
    "pairing-window",
    "reveal",
    "send-approval",
    "send-review",
];
/// What the hub serves before the page has a screen for it, so the page can't ask for it yet.
const UNUSED: [&str; 8] = [
    "attachment-part",
    "listener-removal",
    "listener-status",
    "narrowDeviceCapabilities",
    "recovery-cancel",
    "recovery-status",
    "stopAutoDraft",
    "withdrawProvider",
];
const CURSOR: &str = "1700000000000.01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const READY: &str = r#"{"cursor":"one","type":"ready"}"#;
const PATIENCE: Duration = Duration::from_secs(20);

type Answer = Result<String, String>;

fn refused(code: &str) -> Answer {
    Err(code.to_owned())
}
/// Every route that the hub serves or gets next, and those that it only knows by name.
fn routes() -> Vec<Value> {
    let read = |text| -> Vec<Value> { serde_json::from_str(text).unwrap() };
    let awaited = read(AWAITED);
    let mut routes = read(ROUTES);
    routes.retain(|row| {
        let later = awaited.iter().any(|next| next["id"] == row["id"]);
        assert!(!later || row["state"] == "reserved", "{}", row["id"]);
        !later
    });
    routes.extend(awaited);
    routes
}
/// An answer that the contract admits, about `DEVICE` where the route has to name an item.
fn answer(operation: &str) -> Value {
    if let Some(route) = PRODUCT_ROUTES.iter().find(|route| route.id == operation) {
        return route.item.map_or(json!({ "synthetic": true }), |item| {
            let names = item.rsplit('/').filter(|name| !name.is_empty());
            names.fold(json!(DEVICE), |value, name| json!({ name: value }))
        });
    }
    let cases = VECTORS.iter().flat_map(|text| {
        let document: Value = serde_json::from_str(text).unwrap();
        document["cases"].as_array().unwrap().clone()
    });
    let mut answers = cases.filter(|case| {
        case["action"] == "response" && case["valid"] == true && case["value"].is_object()
    });
    answers.find(|case| case["route"] == operation).unwrap()["value"].clone()
}
fn arguments(operation: &str) -> (Option<&'static str>, Option<&'static str>) {
    if operation == "sync-pause" {
        return (None, Some(r#"{"paused":true}"#));
    }
    let Some(route) = PRODUCT_ROUTES.iter().find(|route| route.id == operation) else {
        return (None, None);
    };
    let about_one = route.parameters.iter().any(|parameter| parameter.required);
    let body = (route.request_bytes > 0).then_some(r#"{"synthetic":true}"#);
    (about_one.then_some(DEVICE), body)
}

fn app() -> (App<MockRuntime>, Receiver<String>) {
    let mut context: Context<MockRuntime> = tauri::generate_context!();
    context.config_mut().identifier = "com.draftyak.tests.hub".into();
    let isolation = prepare_context(&mut context).unwrap();
    let (send, frames) = mpsc::channel();
    let builder = mock_builder().channel_interceptor(move |_, _, _, message| {
        let InvokeResponseBody::Json(message) = message else {
            panic!("a frame is text");
        };
        send.send(message.clone()).is_ok()
    });
    let app = shell::configure(builder, isolation).build(context).unwrap();
    (app, frames)
}
fn invoke(window: &WebviewWindow<MockRuntime>, origin: &str, command: &str, body: Value) -> Answer {
    let request = InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: Url::parse(origin).unwrap(),
        body: InvokeBody::Json(body),
        headers: HeaderMap::new(),
        invoke_key: INVOKE_KEY.into(),
    };
    match get_ipc_response(window, request) {
        Ok(InvokeResponseBody::Raw(bytes)) => Ok(String::from_utf8(bytes).unwrap()),
        Ok(InvokeResponseBody::Json(text)) => Ok(text),
        Err(refusal) => Err(refusal.as_str().unwrap().to_owned()),
    }
}

/// The main window of an app, and the frames that its page is handed.
struct Page {
    app: App<MockRuntime>,
    window: WebviewWindow<MockRuntime>,
    frames: Receiver<String>,
}
impl Page {
    fn new() -> Self {
        let (app, frames) = app();
        let window = shell::open_main(app.handle()).unwrap();
        Self {
            app,
            window,
            frames,
        }
    }
    /// A page whose hub plays `script`.
    fn with(key: &HubKey, script: Value) -> (Self, Arc<HubClient>, Hub, [u8; 32]) {
        let records = TestStore::new();
        let (hub, client, certificate) = block_on(async {
            let (hub, certificate) = paired(&records, PROFILE, key, script).await;
            let client = HubClient::new(opened(&records, PROFILE).await);
            (hub, Arc::new(client), certificate)
        });
        let (page, own) = (Self::new(), client.clone());
        page.api().serve(move || Some(own.clone()));
        (page, client, hub, certificate)
    }
    fn api(&self) -> tauri::State<'_, HubApi> {
        self.app.state()
    }
    fn call(&self, command: &'static str, body: Value) -> JoinHandle<Answer> {
        let window = self.window.clone();
        thread::spawn(move || invoke(&window, &main_origin(), command, body))
    }
    fn start(
        &self,
        operation: &str,
        id: Option<&str>,
        before: Option<&str>,
        body: Option<&str>,
    ) -> JoinHandle<Answer> {
        let request = json!({ "operation": operation, "id": id, "before": before, "body": body });
        self.call("hub_request", request)
    }
    fn request(
        &self,
        operation: &str,
        id: Option<&str>,
        before: Option<&str>,
        body: Option<&str>,
    ) -> Answer {
        self.start(operation, id, before, body).join().unwrap()
    }
    fn status(&self) -> Answer {
        self.request("status", None, None, None)
    }
    fn events(&self, after: Option<&str>) -> JoinHandle<Answer> {
        let request = json!({ "after": after, "channel": "__CHANNEL__:7" });
        self.call("hub_events", request)
    }
}

#[test]
fn the_page_may_name_whatever_the_hub_serves_except_for_the_native_operations() {
    let routes = routes();
    let id = |row: &Value| row["id"].as_str().unwrap().to_owned();
    let served: BTreeSet<_> = routes
        .iter()
        .filter(|row| row["state"] == "served")
        .map(id)
        .collect();
    let names = NATIVE.into_iter().chain(UNUSED).map(str::to_owned);
    let closed: BTreeSet<_> = names.collect();
    assert_eq!(closed.len(), NATIVE.len() + UNUSED.len());
    assert!(closed.is_subset(&served));
    let named: Vec<_> = served.difference(&closed).map(String::as_str).collect();
    let ours: Vec<_> = OPERATIONS.iter().map(|(name, _)| *name).collect();
    assert_eq!(ours, named);
    for (name, api) in OPERATIONS {
        let row = routes.iter().find(|row| row["id"] == *name).unwrap();
        let product = matches!(api, Api::Product);
        assert_eq!(row["contract"] == "product-api", product, "{name}");
        // A device that waits for its confirmation may ask for the status alone.
        let expected = if *name == "status" {
            "known"
        } else {
            "confirmed"
        };
        assert_eq!(row["confirmation"], expected, "{name}");
    }
}

#[test]
fn every_operation_works_from_the_page_and_every_other_one_refuses() {
    let answers: Vec<_> = OPERATIONS
        .iter()
        .map(|(name, _)| answer(name).to_string())
        .collect();
    let script: Vec<_> = answers.iter().map(|text| json!({ "text": text })).collect();
    let (page, _, hub, _) = Page::with(&HubKey::new(), json!(script));
    for ((name, _), answer) in OPERATIONS.iter().zip(&answers) {
        let (id, body) = arguments(name);
        assert_eq!(&page.request(name, id, None, body).unwrap(), answer);
    }

    let routes = routes();
    let others = routes
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .chain(["", "Status", "status ", "/device/v1/status", "GET status"])
        .chain([
            "getMessageLink",
            "startGmailFlow",
            "plugin.install",
            "shell_state",
        ])
        .filter(|name| !OPERATIONS.iter().any(|(ours, _)| ours == name));
    for other in others {
        for (id, body) in [(None, None), (Some(DEVICE), Some("{}"))] {
            assert_eq!(
                page.request(other, id, None, body),
                refused(HUB_OPERATION_FORBIDDEN),
                "{other}"
            );
        }
    }
    let seen = hub.stop();
    assert_eq!(
        (seen.accepted, seen.unexpected),
        (OPERATIONS.len() as u64, 0)
    );
}

#[test]
fn nothing_is_asked_before_there_is_a_client() {
    let page = Page::new();
    for _ in 0..2 {
        assert_eq!(page.status(), refused(HUB_NOT_OPEN));
        assert_eq!(page.events(None).join().unwrap(), refused(HUB_NOT_OPEN));
        assert_eq!(
            page.call("hub_events_stop", json!({})).join().unwrap(),
            Ok("null".to_owned())
        );
        assert_eq!(
            page.request("admin", None, None, None),
            refused(HUB_OPERATION_FORBIDDEN)
        );
        page.api().serve(|| None);
    }
}

#[test]
fn requests_and_answers_outside_the_contract_are_refused() {
    let padded = |bytes: usize| format!("{:bytes$}", r#"{"synthetic":true}"#);
    let script = json!([
        { "text": padded(4096) },
        { "text": padded(4097) },
        { "text": answer("getAccount").to_string().replace(DEVICE, "01JAZ3W3B6Q8M2V0G5T9K4X7RJ") },
        { "text": r#"{"repeated":1,"repeated":2}"# },
    ]);
    let (page, _, hub, _) = Page::with(&HubKey::new(), script);
    let long = padded(4097);
    for (operation, id, before, body) in [
        ("putOwnerSettings", None, None, Some(long.as_str())),
        (
            "putOwnerSettings",
            None,
            None,
            Some(r#"{"twice":1,"twice":2}"#),
        ),
        ("putOwnerSettings", None, None, Some("DYTEST")),
        ("putOwnerSettings", None, None, None),
        ("getOwnerSettings", None, None, Some("{}")),
        ("getOwnerSettings", Some(DEVICE), None, None),
        ("getAccount", None, None, None),
        ("getAccount", Some("../settings"), None, None),
        ("pageAccounts", None, Some(CURSOR), None),
        ("pageMessages", Some(DEVICE), Some("older"), None),
        ("status", None, Some(CURSOR), None),
        ("status", Some(DEVICE), None, None),
        ("sync-pause", None, None, Some(r#"{"paused":1}"#)),
    ] {
        assert_eq!(
            page.request(operation, id, before, body),
            refused("HUB_REQUEST_INVALID"),
            "{operation}"
        );
    }
    let settings = page.request("getOwnerSettings", None, None, None);
    assert_eq!(settings.unwrap(), padded(4096));
    for (operation, id) in [
        ("getOwnerSettings", None),
        ("getAccount", Some(DEVICE)),
        ("pageAccounts", None),
    ] {
        assert_eq!(
            page.request(operation, id, None, None),
            refused("HUB_ANSWER_INVALID"),
            "{operation}"
        );
    }
    let seen = hub.stop();
    assert_eq!((seen.accepted, seen.unexpected), (4, 0));
}

#[test]
fn a_hub_that_stops_during_a_request_may_have_done_it_and_is_not_asked_again() {
    let (key, pause) = (HubKey::new(), r#"{"paused":true}"#);
    let (page, client, mut hub, certificate) = Page::with(&key, json!([{ "silent": true }]));
    let asked = page.start("sync-pause", None, None, Some(pause));
    hub.event("request");
    hub.drop_connections();
    assert_eq!(asked.join().unwrap(), refused("HUB_UNANSWERED"));
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (1, 0));
    assert_eq!(page.status(), refused("HUB_UNREACHABLE"));

    let hub = key.serve(certificate, json!([{ "text": pause }]));
    let address = hub.address.parse().unwrap();
    client.set_local_address(Some(address)).unwrap();
    assert_eq!(
        page.request("sync-pause", None, None, Some(pause)),
        Ok(pause.to_owned())
    );
    assert_eq!(hub.stop().requests, 1);
}

#[test]
fn a_revoked_device_is_refused_and_a_forgotten_hub_is_not_asked() {
    let refusal = json!({ "status": 403, "text": r#"{"code":"FORBIDDEN"}"# });
    let (page, client, hub, _) = Page::with(&HubKey::new(), json!([refusal, refusal]));
    assert_eq!(page.status(), refused("FORBIDDEN"));
    assert_eq!(
        page.events(None).join().unwrap(),
        refused("HUB_EVENTS_REFUSED")
    );
    block_on(client.trust().forget()).unwrap();
    assert_eq!(page.status(), refused("HUB_NOT_PAIRED"));
    assert_eq!(page.events(None).join().unwrap(), refused("HUB_NOT_PAIRED"));
    assert_eq!(hub.stop().accepted, 2);
}

#[test]
fn thirty_two_calls_at_once_are_answered() {
    let status = answer("status").to_string();
    let script = vec![json!({ "text": status }); CALLS];
    let (page, _, hub, _) = Page::with(&HubKey::new(), json!(script));
    let calls: Vec<_> = (0..CALLS)
        .map(|_| page.start("status", None, None, None))
        .collect();
    for call in calls {
        assert_eq!(call.join().unwrap().as_ref(), Ok(&status));
    }
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (CALLS as u64, 0));
}

#[test]
fn one_more_call_is_refused_and_all_open_ones_end_with_the_trust() {
    let script = vec![json!({ "silent": true }); CALLS];
    let (page, client, hub, _) = Page::with(&HubKey::new(), json!(script));
    let calls: Vec<_> = (0..CALLS)
        .map(|_| page.start("status", None, None, None))
        .collect();
    let deadline = Instant::now() + PATIENCE;
    while page.api().calls.available_permits() > 0 {
        assert!(Instant::now() < deadline, "the calls never started");
        thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(page.status(), refused(HUB_TOO_MANY_CALLS));
    block_on(client.trust().forget()).unwrap();
    for call in calls {
        let code = call.join().unwrap().unwrap_err();
        assert!(["HUB_TRUST_CHANGED", "HUB_NOT_PAIRED"].contains(&code.as_str()));
    }
    assert_eq!(page.api().calls.available_permits(), CALLS);
    assert_eq!(hub.stop().unexpected, 0);
}

#[test]
fn events_reach_the_page_as_text_until_it_stops_them_or_is_loaded_again() {
    let script = json!([{ "frames": [READY] }, { "frames": [READY] }, {}]);
    let (page, _, hub, _) = Page::with(&HubKey::new(), script);
    let stop = || {
        let stopped = page.call("hub_events_stop", json!({})).join().unwrap();
        assert_eq!(stopped, Ok("null".to_owned()));
    };
    let ends: [&dyn Fn(); 2] = [&stop, &|| page.api().page_ended()];
    for end in ends {
        let open = page.events(Some("zero"));
        let message = page.frames.recv_timeout(PATIENCE).unwrap();
        assert_eq!(serde_json::from_str::<String>(&message).unwrap(), READY);
        assert_eq!(hub.event("stream")["request"], r#"{"after":"zero"}"#);
        end();
        assert_eq!(open.join().unwrap(), Ok("1".to_owned()));
        hub.event("closed");
    }
    let outside = page.events(Some("\u{e9}")).join().unwrap();
    assert_eq!(outside, refused("HUB_REQUEST_INVALID"));
    assert_eq!(hub.stop().unexpected, 0);
}

#[test]
fn only_the_main_document_in_the_main_window_reaches_these_commands() {
    let calls = [
        (
            "hub_events",
            json!({ "after": null, "channel": "__CHANNEL__:7" }),
        ),
        ("hub_events_stop", json!({})),
        ("hub_request", json!({ "operation": "status" })),
    ];
    let main = Page::new();
    for (command, body) in &calls {
        let foreign = "https://untrusted.invalid";
        let refusal = invoke(&main.window, foreign, command, body.clone()).unwrap_err();
        assert!(refusal.contains("not allowed"), "{refusal}");
    }

    let (app, _frames) = app();
    let url = format!("{}/index.html", trusted_origin()).parse().unwrap();
    let window = WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(url))
        .use_https_scheme(true)
        .build()
        .unwrap();
    for (command, body) in calls {
        let answer = invoke(&window, &trusted_origin(), command, body);
        assert_eq!(answer, refused("SHELL_FORBIDDEN"), "{command}");
    }
}
