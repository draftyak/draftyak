use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    sync::Arc,
    thread,
};

use draftyak_desktop::{
    device_store::DeviceStore, hub_api::HubApi, shell, transport_adapter::HubClient,
    trust::HubTrust, window_security::MAIN_LABEL,
};
use draftyak_transport::key_store::{HubPairing, testing::TestStore};
use hub::{Hub, HubKey};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, WebviewWindow, Wry, async_runtime::block_on};

use super::{Profile, evaluate, until};

#[path = "../../../../../crates/draftyak-transport/tests/support/device-hub-peer.rs"]
mod hub;

const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const READY: &str = r#"{"cursor":"one","type":"ready"}"#;
const STATUS: &str = r#"{"capabilities":["read"],"confirmed":true,"deviceId":"01JAZ3W3B6Q8M2V0G5T9K4X7RH","epoch":3,"testUpstreams":false}"#;
const LOADED: &str = "document.readyState === 'complete' && window.dytest === undefined";
const SEEN: &str = "window.dytest";
const REQUESTS: &str = r#"(() => {
	const seen = {};
	window.dytest = seen;
	const text = (answer) => answer instanceof ArrayBuffer && new TextDecoder().decode(answer);
	for (const operation of ["status", "admin"])
		window.__TAURI_INTERNALS__
			.invoke("hub_request", { operation, id: null, before: null, body: null })
			.then((answer) => { seen[operation] = text(answer); },
				(reason) => { seen[operation] = String(reason); });
	return true;
})()"#;
/// Asks for the events after the cursor that is put in for `AFTER`.
const EVENTS: &str = r#"(() => {
	const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
	const seen = { frames: [] };
	window.dytest = seen;
	const channel = transformCallback((message) => { seen.frames.push(message); });
	const ended = (value) => { seen.ended = String(value); };
	invoke("hub_events", { after: AFTER, channel: `__CHANNEL__:${channel}` }).then(ended, ended);
	const fetched = () => { seen.fetched = true; };
	invoke("plugin:__TAURI_CHANNEL__|fetch", null).then(fetched, fetched);
	return true;
})()"#;

fn listen(window: &WebviewWindow<Wry>, after: &str) {
    let script = EVENTS.replace("AFTER", after);
    assert_eq!(evaluate(window, &script), Value::Bool(true));
}

fn loaded(window: &WebviewWindow<Wry>) {
    until("the page", || {
        (evaluate(window, LOADED) == Value::Bool(true)).then_some(())
    });
}

/// More frames than may be on their way at once, one of them as large as the contract admits.
fn frames() -> Vec<String> {
    let ids: Vec<_> = (0..100)
        .map(|n| format!("01JAZ3W3B6Q8M2V0G5T9K4X{n:03}"))
        .collect();
    let event = |cursor: String, kind: &str, ids: &[String]| {
        json!({ "cursor": cursor, "ids": ids, "kind": kind, "type": "event" }).to_string()
    };
    let largest = event("\u{1}".repeat(512), &"k".repeat(64), &ids);
    let small = (0..150).map(|n| event(n.to_string(), "draft.updated", &[]));
    [READY.to_owned(), largest]
        .into_iter()
        .chain(small)
        .collect()
}

fn drive(app: &AppHandle<Wry>, hub: Hub) {
    let main = until("the main window", || app.get_webview_window(MAIN_LABEL));
    loaded(&main);
    assert_eq!(evaluate(&main, REQUESTS), Value::Bool(true));
    let seen = until("the answers", || {
        let seen = evaluate(&main, SEEN);
        (!seen["status"].is_null() && !seen["admin"].is_null()).then_some(seen)
    });
    assert_eq!(seen["status"], STATUS);
    assert_eq!(seen["admin"], "HUB_OPERATION_FORBIDDEN");
    hub.event("closed");

    let expected: Vec<_> = frames()
        .into_iter()
        .enumerate()
        .map(|(index, message)| json!({ "index": index, "message": message }))
        .collect();
    listen(&main, "null");
    let seen = until("the frames", || {
        let seen = evaluate(&main, SEEN);
        let received = seen["frames"].as_array().map_or(0, Vec::len);
        (received >= expected.len()).then_some(seen)
    });
    assert_eq!(seen["frames"], json!(expected));
    // The stream is open, and the isolation frame gave Tauri's own command no answer.
    assert_eq!(
        (&seen["ended"], &seen["fetched"]),
        (&Value::Null, &Value::Null)
    );

    evaluate(&main, "location.reload()");
    hub.event("closed");
    loaded(&main);
    listen(&main, "'two'");
    let ready = json!({ "frames": [{ "index": 0, "message": READY }] });
    let mut last = Value::Null;
    until("the new page's stream", || {
        let seen = evaluate(&main, SEEN);
        if seen != last {
            println!("the new page: {seen}");
            last = seen.clone();
        }
        (seen == ready).then_some(())
    });
    // Tauri repeats a call whose answer breaks off, and the page that goes can still do that. So
    // this stream isn't always the next one.
    while !hub.event("stream")["request"].to_string().contains("two") {}
    main.close().unwrap();
    hub.event("closed");
    let seen = hub.stop();
    println!("the hub saw {} connections", seen.accepted);
    assert_eq!((seen.rejected, seen.unexpected), (0, 0));
}

async fn opened(records: &TestStore) -> HubTrust {
    HubTrust::open(DeviceStore::from(records.open("dytest-client").unwrap())).await
}

/// A device that is paired with a hub that plays `script`.
async fn paired(script: Value) -> (Hub, Arc<HubClient>) {
    let (records, key) = (TestStore::new(), HubKey::new());
    let trust = opened(&records).await;
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let hub = key.serve(attempted.transport_spki_hash(), script);
    let pairing = HubPairing::new(DEVICE, 3, std::slice::from_ref(&hub.address)).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();
    (hub, Arc::new(HubClient::new(opened(&records).await)))
}

/// Tauri's mock runtime reports neither a page load nor a closed window. Only this test shows that
/// both end the stream.
pub fn test() {
    let profile = Profile::new();
    let (context, isolation) = profile.context("com.draftyak.test.hub");
    let script = json!([
        { "text": STATUS },
        { "frames": frames() },
        { "frames": [READY] },
        { "frames": [READY] },
    ]);
    let (hub, client) = block_on(paired(script));
    let own = profile.0.clone();
    let app = shell::configure(tauri::Builder::<Wry>::default(), isolation)
        .setup(move |app| {
            assert!(app.path().app_local_data_dir()?.starts_with(&own));
            app.state::<HubApi>().serve(move || Some(client.clone()));
            shell::open_main(app.handle())?;
            Ok(())
        })
        .build(context)
        .unwrap();
    let handle = app.handle().clone();
    let driver = thread::spawn(move || {
        let driven = catch_unwind(AssertUnwindSafe(|| drive(&handle, hub)));
        if driven.is_err() {
            handle.exit(77);
        }
        driven.is_ok()
    });
    app.run_return(|_, _| {});
    assert!(driver.join().unwrap());
    profile.remove();
}
