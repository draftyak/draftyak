use std::{
    fs,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant},
};

use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Context, Manager, WebviewWindow, Wry, async_runtime::block_on,
    utils::config::AppDirectoriesOverride,
};

use super::{HubApi, catalogue::HUB_OPERATION_FORBIDDEN};
use crate::{
    autostart::tests::Folder,
    shell,
    transport_adapter::{
        HubClient,
        tests::{
            PROFILE,
            hub::{Hub, HubKey},
            opened, paired,
        },
    },
    window_security::{MAIN_LABEL, prepare_context},
};

const WAIT: Duration = Duration::from_secs(30);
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
const EVENTS: &str = r#"(() => {
	const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
	const seen = { frames: [] };
	window.dytest = seen;
	const channel = transformCallback((message) => { seen.frames.push(message); });
	const ended = (value) => { seen.ended = String(value); };
	invoke("hub_events", { after: null, channel: `__CHANNEL__:${channel}` }).then(ended, ended);
	const fetched = () => { seen.fetched = true; };
	invoke("plugin:__TAURI_CHANNEL__|fetch", null).then(fetched, fetched);
	return true;
})()"#;

fn until<T>(what: &str, mut look: impl FnMut() -> Option<T>) -> T {
    let by = Instant::now() + WAIT;
    loop {
        if let Some(found) = look() {
            return found;
        }
        assert!(Instant::now() < by, "{what} took too long");
        thread::sleep(Duration::from_millis(50));
    }
}

fn evaluate(window: &WebviewWindow<Wry>, script: &str) -> Value {
    let (sender, value) = mpsc::channel();
    let asked = window.eval_with_callback(script, move |json| {
        let _ = sender.send(json);
    });
    if asked.is_err() {
        return Value::Null;
    }
    let json = value.recv_timeout(Duration::from_secs(5));
    json.map_or(Value::Null, |json| {
        serde_json::from_str(&json).unwrap_or(Value::Null)
    })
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

fn drive(app: &AppHandle<Wry>, hub: &Hub) {
    let main = until("the main window", || app.get_webview_window(MAIN_LABEL));
    loaded(&main);
    assert_eq!(evaluate(&main, REQUESTS), Value::Bool(true));
    let seen = until("the answers", || {
        let seen = evaluate(&main, SEEN);
        (!seen["status"].is_null() && !seen["admin"].is_null()).then_some(seen)
    });
    assert_eq!(seen["status"], STATUS);
    assert_eq!(seen["admin"], HUB_OPERATION_FORBIDDEN);
    hub.event("closed");

    let expected: Vec<_> = frames()
        .into_iter()
        .enumerate()
        .map(|(index, message)| json!({ "index": index, "message": message }))
        .collect();
    assert_eq!(evaluate(&main, EVENTS), Value::Bool(true));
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
    assert_eq!(evaluate(&main, EVENTS), Value::Bool(true));
    hub.event("stream");
    main.close().unwrap();
    hub.event("closed");
}

/// Tauri's mock runtime reports neither a page load nor a closed window. Only this test shows that
/// both end the stream.
#[test]
#[ignore = "opens a window on this desktop for a few seconds"]
fn the_page_reaches_the_hub_through_the_real_engine() {
    let folder = Folder::new();
    let profile = folder.join("profile");
    let mut context: Context<Wry> = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = "com.draftyak.test.hub".into();
    config.app.app_directories_override = Some(AppDirectoriesOverride::Root(profile.clone()));
    let isolation = prepare_context(&mut context).unwrap();
    let records = TestStore::new();
    let script = json!([
        { "text": STATUS },
        { "frames": frames() },
        { "frames": [READY] },
    ]);
    let (hub, client) = block_on(async {
        let (hub, _) = paired(&records, PROFILE, &HubKey::new(), script).await;
        let client = HubClient::new(opened(&records, PROFILE).await);
        (hub, Arc::new(client))
    });
    let own = profile.clone();
    let app = shell::configure(tauri::Builder::<Wry>::default().any_thread(), isolation)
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
        let driven = catch_unwind(AssertUnwindSafe(|| drive(&handle, &hub)));
        if driven.is_err() {
            handle.exit(77);
        }
        driven.is_ok()
    });
    app.run_return(|_, _| {});
    assert!(driver.join().unwrap());
    until("WebView2 to let go of the profile", || {
        (!profile.exists() || fs::remove_dir_all(&profile).is_ok()).then_some(())
    });
}
