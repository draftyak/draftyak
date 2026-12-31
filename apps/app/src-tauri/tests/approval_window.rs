//! The approval window in the system's own web engine: the real protocol, isolation frame, content
//! policy, Trusted Types and time zone, with a hostile message. The tests of the main window run in
//! this program too.

use std::{
    fs,
    process::ExitCode,
    sync::{Arc, mpsc},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use draftyak_desktop::{
    approval::{
        desk::Desk,
        send::{
            SendPanel,
            hub::{Answer, Changes, Failure, Parties, SendHub, Signed},
        },
        snapshot::{Fetched, Refusal, Review},
        time::Clock,
    },
    shell, window_security,
};
use draftyak_protocol::{
    hash::jcs_sha256, schedule::render_local_wall_time, statements::send::SendStatement,
};
use serde_json::{Value, json};
use tauri::{
    AppHandle, Context, Manager, WebviewWindow, Wry, utils::config::AppDirectoriesOverride,
};
use zeroize::Zeroizing;

mod engine;
mod main_window;

const IDENTIFIER: &str = "com.draftyak.test.approval-window";
/// `request_exit` can fall back to a plain exit, which must not pass for success.
const FINISHED: i32 = 77;
const OUTBOX: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
const OWNER: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RF";
const HOSTILE: &str =
    "<img src=x onerror=\"window.ran=1\"><script>window.ran=1</script>\u{202e}gpj.exe";
/// What the reader sees of it: the control character is named.
const HOSTILE_SHOWN: &str =
    "<img src=x onerror=\"window.ran=1\"><script>window.ran=1</script>U+202Egpj.exe";

type Checked<T> = Result<T, String>;

const PAGE: &str = r#"(() => {
	const texts = (selector) => [...document.querySelectorAll(selector)].map((x) => x.textContent);
	const root = document.documentElement;
	return {
		ready: document.querySelector("main")?.getAttribute("aria-busy") === "false",
		titles: texts("h1"),
		messages: texts(".message"),
		data: texts(".data"),
		facts: texts("dd"),
		status: texts("[role=status]"),
		alerts: texts("[role=alert]"),
		notes: texts(".muted"),
		active: document.querySelectorAll(
			"a, img, svg, form, object, embed, base, main script, main style, main iframe",
		).length,
		scripts: document.scripts.length,
		ran: window.ran !== undefined,
		fits: root.scrollWidth <= root.clientWidth,
		probed: window.probe !== undefined,
		typed: [...document.querySelectorAll("input")].map((x) => x.value),
	};
})()"#;

const REFUSED_AT_ONCE: &str = r#"(() => {
	const attempt = (action) => {
		try {
			action();
			return "allowed";
		} catch (error) {
			return error.name;
		}
	};
	const frame = document.getElementById("__tauri_isolation__");
	return {
		typed: window.trustedTypes !== undefined,
		html: attempt(() => { document.createElement("div").innerHTML = "<b>x</b>"; }),
		script: attempt(() => { document.createElement("script").textContent = "window.ran = 1"; }),
		address: attempt(() => { document.createElement("script").src = "review.js"; }),
		frozen: Object.isFrozen(Object.prototype),
		isolated: frame?.getAttribute("sandbox") === "allow-scripts" && !frame.contentDocument,
		stored: localStorage.length + sessionStorage.length + document.cookie.length,
		opened: window.open("index.html") !== null,
	};
})()"#;

const START_PROBE: &str = r#"(() => {
	const probe = { violations: [] };
	window.probe = probe;
	document.addEventListener("securitypolicyviolation", (event) => {
		probe.violations.push(event.effectiveDirective);
	});
	const settle = (name, action) => (async () => action())().then(
		() => { probe[name] = "allowed"; },
		() => { probe[name] = "refused"; },
	);
	const command = (name, payload) => window.__TAURI_INTERNALS__.invoke(name, payload);
	settle("image", () => new Promise((load, fail) => {
		const image = new Image();
		image.onload = load;
		image.onerror = fail;
		image.src = "https://untrusted.invalid/x.png";
	}));
	settle("foreign", () => fetch("https://untrusted.invalid/"));
	settle("worker", () => navigator.serviceWorker.register("review.js"));
	// The isolation frame answers nothing at all to a command that isn't this window's.
	settle("command", () => command("shell_state"));
	settle("mode", () => command("shell_select_mode", { mode: "hub" }));
	settle("review", () => command("review_open", { kind: "send", id: "01JAZ3W3B6Q8M2V0G5T9K4X7RC" }));
	command("panel_close", { serial: 0 }).then(
		() => { probe.earlier = "allowed"; },
		(code) => { probe.earlier = code; },
	);
	// While a script from outside runs, the engine lets it make code from text. The page may not.
	const later = new Promise((turn) => setTimeout(turn));
	settle("code", () => later.then(() => Function("return 1")()));
	settle("own", () => fetch("clock.json"));
	return true;
})()"#;

/// Puts markup and scripts made from text into the page, as a hole in it would.
const SMUGGLE: &str = r#"(() => {
	const attempt = (action) => {
		try {
			action();
		} catch {
			// Trusted Types refuse it before it is in the page.
		}
	};
	attempt(() => {
		const box = document.createElement("div");
		document.body.append(box);
		box.innerHTML = '<img src="x" onerror="window.ran = 1">';
	});
	for (const [name, value] of [
		["textContent", "window.ran = 1"],
		["src", "data:text/javascript,window.ran=1"],
		["src", "https://untrusted.invalid/x.js"],
	])
		attempt(() => {
			const script = document.createElement("script");
			script[name] = value;
			document.body.append(script);
		});
	return true;
})()"#;

fn ensure(holds: bool, what: &str, seen: &Value) -> Checked<()> {
    if holds {
        Ok(())
    } else {
        Err(format!("{what}: {seen}"))
    }
}

fn evaluate(window: &WebviewWindow<Wry>, script: &str) -> Checked<Value> {
    let (sender, receiver) = mpsc::sync_channel(1);
    window
        .eval_with_callback(script, move |json| {
            let _ = sender.send(json);
        })
        .map_err(|error| error.to_string())?;
    let json = receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    serde_json::from_str(&json).map_err(|error| error.to_string())
}

/// Evaluates `script` until its value is accepted.
fn until(
    window: &WebviewWindow<Wry>,
    script: &str,
    what: &str,
    accept: impl Fn(&Value) -> bool,
) -> Checked<Value> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        // A window that is still loading may not answer yet.
        let seen = evaluate(window, script);
        match seen {
            Ok(value) if accept(&value) => return Ok(value),
            other if Instant::now() > deadline => return Err(format!("{what}: {other:?}")),
            _ => thread::sleep(Duration::from_millis(100)),
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn review(snapshot: &Value) -> Result<Review, Refusal> {
    let review = json!({
        "id": OUTBOX, "snapshot": snapshot, "contentHash": jcs_sha256(snapshot).unwrap(),
        "flags": [], "flagsHash": jcs_sha256(&json!([])).unwrap(), "state": "PENDING_APPROVAL",
        "stateReason": null, "requiredUsers": [OWNER], "expiresAt": now() + 3 * 86_400_000
    });
    let status = json!({
        "deviceId": "01JAZ3W3B6Q8M2V0G5T9K4X7RJ", "epoch": 1, "confirmed": true,
        "capabilities": ["read", "approve"], "testUpstreams": true
    });
    Review::check(
        OUTBOX,
        &"a".repeat(64),
        &Fetched {
            status: &serde_json::to_vec(&status).unwrap(),
            review: &serde_json::to_vec(&review).unwrap(),
            scheduling: None,
            revisions: None,
        },
    )
}

fn hostile_email() -> Value {
    let send = now() / 60_000 * 60_000 + 2 * 86_400_000;
    let zone = "Australia/Lord_Howe";
    json!({
        "v": 1, "hub": "a".repeat(64), "epoch": 1, "outbox": OUTBOX,
        "account": "01JAZ3W3B6Q8M2V0G5T9K4X7RD", "conversation": null, "kind": "email",
        "email": {
            "from": "owner@example.test", "to": ["ops@xn--pypal-4ve.example"], "cc": [], "bcc": [],
            "subject": HOSTILE, "references": []
        },
        "body": {"text": HOSTILE, "footer": "w".repeat(5000)},
        "attachments": [{
            "filename": HOSTILE, "contentType": "text/html", "size": 5, "sha256": "d".repeat(64)
        }],
        "schedule": {
            "kind": "at", "notBefore": send, "zone": zone,
            "localWallTime": render_local_wall_time(send, zone).unwrap(),
            "latenessSec": 3600, "holdIfNewInbound": true
        },
        "source": {
            "draft": "01JAZ3W3B6Q8M2V0G5T9K4X7RE", "rev": 1,
            "authors": [{"kind": "ai", "id": OWNER}]
        }
    })
}

fn chat() -> Value {
    let mut snapshot = hostile_email();
    let members = snapshot.as_object_mut().unwrap();
    members.remove("email");
    members.insert("kind".into(), json!("chat"));
    members.insert("schedule".into(), json!({"kind": "now"}));
    members.insert("attachments".into(), json!([]));
    members.insert("body".into(), json!({"text": "Hello", "footer": ""}));
    members.insert("conversation".into(), json!("01JAZ3W3B6Q8M2V0G5T9K4X7RH"));
    members.insert(
        "chat".into(),
        json!({
            "channelId": "C024BE91L", "channelName": "general", "channelType": "public",
            "external": false, "shared": false, "memberCount": 12, "broadcast": false
        }),
    );
    snapshot
}

fn has(value: &Value, text: &str) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(text)))
}

fn hostile_text_is_only_text(window: &WebviewWindow<Wry>) -> Checked<()> {
    let page = until(window, PAGE, "the review never appeared", |page| {
        page["ready"] == true && has(&page["status"], "Waiting for your approval")
    })?;
    ensure(has(&page["titles"], "Review new email"), "title", &page)?;
    ensure(has(&page["messages"], HOSTILE_SHOWN), "message text", &page)?;
    let shown = page["data"]
        .as_array()
        .map_or(0, |all| all.iter().filter(|x| **x == HOSTILE_SHOWN).count());
    ensure(shown == 2, "subject and file name", &page)?;
    ensure(
        page["active"] == 0 && page["scripts"] == 1 && page["ran"] == false,
        "nothing in the message is active",
        &page,
    )?;
    ensure(page["fits"] == true, "one long word widens the page", &page)?;
    if let Some(zone) = Clock::system().zone() {
        let here = page["facts"].as_array().is_some_and(|facts| {
            facts
                .iter()
                .any(|fact| fact.as_str().is_some_and(|fact| fact.ends_with(zone)))
        });
        ensure(here, "the system's time zone", &page)?;
    }
    Ok(())
}

fn the_page_cannot_reach_out(app: &AppHandle<Wry>, window: &WebviewWindow<Wry>) -> Checked<()> {
    let seen = evaluate(window, REFUSED_AT_ONCE)?;
    // WebKit on macOS 15 doesn't know Trusted Types yet. There the content policy alone has to keep
    // smuggled code from running, which is checked below for every engine.
    let typed = seen["typed"] == true;
    if typed || !cfg!(target_os = "macos") {
        for sink in ["html", "script", "address"] {
            ensure(seen[sink] != "allowed", sink, &seen)?;
        }
    }
    ensure(
        seen["frozen"] == true && seen["isolated"] == true,
        "isolation with frozen prototypes",
        &seen,
    )?;
    ensure(
        seen["stored"] == 0 && seen["opened"] == false,
        "storage and windows",
        &seen,
    )?;
    let before = window.url().map_err(|error| error.to_string())?;
    evaluate(window, START_PROBE)?;
    let expected = json!({
        "image": "refused", "foreign": "refused", "worker": "refused", "code": "refused",
        "own": "allowed", "earlier": "PANEL_CHANGED"
    });
    let probe = until(window, "window.probe ?? null", "refusals", |probe| {
        expected
            .as_object()
            .unwrap()
            .iter()
            .all(|(name, outcome)| probe[name] == *outcome)
    })?;
    for directive in ["connect-src", "img-src"] {
        ensure(has(&probe["violations"], directive), directive, &probe)?;
    }
    evaluate(window, SMUGGLE)?;
    if !typed {
        until(window, "window.probe", "refused scripts", |probe| {
            let refused = probe["violations"].as_array().into_iter().flatten();
            let scripts = refused.filter_map(Value::as_str);
            scripts
                .filter(|name| name.starts_with("script-src"))
                .count()
                >= 2
        })?;
    }
    evaluate(
        window,
        r#"window.location.assign("https://untrusted.invalid/"), true"#,
    )?;
    thread::sleep(Duration::from_secs(1));
    let after = window.url().map_err(|error| error.to_string())?;
    ensure(
        before == after
            && after
                .as_str()
                .starts_with(&window_security::trusted_origin()),
        "the page left its origin",
        &json!([before.as_str(), after.as_str()]),
    )?;
    let probe = evaluate(window, "window.probe ?? null")?;
    for command in ["command", "mode", "review"] {
        ensure(probe.get(command).is_none(), command, &probe)?;
    }
    let page = evaluate(window, PAGE)?;
    ensure(
        page["probed"] == true && page["ready"] == true && page["ran"] == false,
        "still there, and nothing ran",
        &page,
    )?;
    ensure(app.webview_windows().len() == 2, "no new window", &page)
}

fn a_foreign_window_gets_nothing(app: &AppHandle<Wry>) -> Checked<()> {
    let main = app
        .get_webview_window(window_security::MAIN_LABEL)
        .ok_or("no main window")?;
    let script = format!(
        r#"(() => {{
	window.probe ??= {{}};
	for (const name of ["index.html", "review.json", "clock.json"]) {{
		fetch("{}/" + name, {{ mode: "no-cors" }}).then(
			() => {{ window.probe[name] = "allowed"; }},
			() => {{ window.probe[name] = "refused"; }},
		);
	}}
	return true;
}})()"#,
        window_security::trusted_origin()
    );
    until(&main, "document.readyState", "main window", |state| {
        state == "complete"
    })?;
    evaluate(&main, &script)?;
    until(&main, "window.probe ?? null", "foreign window", |probe| {
        ["index.html", "review.json", "clock.json"]
            .iter()
            .all(|name| probe[name] == "refused")
    })?;
    Ok(())
}

/// No hub is there, so an approval ends before anything is sent.
struct Silent;

const UNREACHED: Failure = Failure {
    code: "HUB_UNREACHABLE",
    may_have_applied: false,
};

impl SendHub for Silent {
    fn parties(&self) -> Answer<'_, Parties> {
        Box::pin(async { Err(UNREACHED) })
    }

    fn ask<'a>(
        &'a self,
        _: &'static str,
        _: Option<&'a str>,
        _: Option<Zeroizing<Vec<u8>>>,
    ) -> Answer<'a, Vec<u8>> {
        Box::pin(async { Err(UNREACHED) })
    }

    fn sign(&self, _: SendStatement) -> Result<Signed, Failure> {
        Err(UNREACHED)
    }

    fn follow(&self, _: &str) -> Box<dyn Changes> {
        unreachable!("DYTEST this window doesn't follow a hub")
    }
}

/// Opens the review in the approval window, as the app does.
fn open(app: &AppHandle<Wry>, read: Result<Review, Refusal>) -> Checked<WebviewWindow<Wry>> {
    let desk = app.state::<Desk>();
    let before = desk.shown().map_or(0, |(serial, _)| serial);
    let now = Arc::new(Clock::system);
    let panel = SendPanel::new(Arc::new(Silent), OUTBOX.to_owned(), read, now);
    shell::open_panel(app, Box::new(panel)).map_err(|error| error.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if desk.shown().is_some_and(|(serial, _)| serial > before)
            && let Some(window) = app.get_webview_window(window_security::TRUSTED_LABEL)
        {
            return Ok(window);
        }
        if Instant::now() > deadline {
            return Err("the approval window never opened".into());
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn a_press_brings_the_next_form(window: &WebviewWindow<Wry>) -> Checked<()> {
    until(
        window,
        r#"[...document.querySelectorAll("button")].some((x) => x.textContent === "Approve" && !x.disabled)"#,
        "the review never took a press",
        |open| open == true,
    )?;
    evaluate(
        window,
        r#"(() => {
	document.querySelector("input[type=password]").value = "123456";
	[...document.querySelectorAll("button")].find((x) => x.textContent === "Approve").click();
	return true;
})()"#,
    )?;
    let page = until(window, PAGE, "the press never came back", |page| {
        has(
            &page["alerts"],
            "The hub didn't answer. Try again. Nothing was approved.",
        )
    })?;
    ensure(page["typed"] == json!([""]), "the PIN stays", &page)
}

fn drive(app: &AppHandle<Wry>) -> Checked<()> {
    let failed = |error: tauri::Error| error.to_string();
    let desk = app.state::<Desk>();
    let window = shell::open_trusted(app).map_err(failed)?;
    until(&window, PAGE, "the empty window never appeared", |page| {
        page["ready"] == true && has(&page["notes"], "No review is open.")
    })?;

    let window = open(app, review(&hostile_email()))?;
    hostile_text_is_only_text(&window)?;
    the_page_cannot_reach_out(app, &window)?;
    a_foreign_window_gets_nothing(app)?;

    let window = open(app, review(&chat()))?;
    let page = until(&window, PAGE, "the next review never appeared", |page| {
        has(&page["titles"], "Review chat message")
            && page["ready"] == true
            && page["probed"] == false
    })?;
    ensure(
        page["messages"] == json!(["Hello"])
            && has(
                &page["alerts"],
                "This took the place of what was open here before. Read it before you go on.",
            ),
        "the earlier review is gone, and the page says so",
        &page,
    )?;
    a_press_brings_the_next_form(&window)?;

    window.close().map_err(failed)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while desk.shown().is_some() || app.webview_windows().len() > 1 {
        if Instant::now() > deadline {
            return Err("closing the window left its review open".into());
        }
        thread::sleep(Duration::from_millis(50));
    }

    let window = open(app, Err(Refusal::ContentMismatch))?;
    let page = until(&window, PAGE, "the refusal never appeared", |page| {
        has(&page["alerts"], "The message doesn't match its hash.")
    })?;
    ensure(
        page["messages"] == json!([]),
        "a refusal shows no message",
        &page,
    )
}

fn hostile_message() {
    let profile = std::env::temp_dir().join(format!("draftyak-approval-{}", std::process::id()));
    fs::create_dir(&profile).expect("a new profile directory");
    let mut context: Context<Wry> = tauri::generate_context!();
    context.config_mut().identifier = IDENTIFIER.into();
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(profile.clone()));
    let isolation = window_security::prepare_context(&mut context).expect("isolated context");
    let expected = profile.clone();
    let app = shell::configure(tauri::Builder::<Wry>::default(), isolation)
        .setup(move |app| {
            if app.path().app_local_data_dir()? != expected {
                return Err("the test must not touch a real profile".into());
            }
            shell::open_main(app.handle())?;
            Ok(())
        })
        .build(context)
        .expect("the app starts");
    let handle = app.handle().clone();
    let (sender, receiver) = mpsc::sync_channel(1);
    let driver = thread::spawn(move || {
        let _ = sender.send(drive(&handle));
        handle.exit(FINISHED);
    });
    let code = app.run_return(|_, _| {});
    let _ = driver.join();
    // The engine may still hold its files for a moment; what stays is an empty test profile.
    let _ = fs::remove_dir_all(&profile);
    let result = receiver.try_recv();
    assert_eq!((code, result), (FINISHED, Ok(Ok(()))));
}

fn main() -> ExitCode {
    engine::run(&[
        (
            "a_hostile_message_stays_text_in_the_window",
            hostile_message,
        ),
        (
            "the_page_saves_the_first_choice_and_a_second_one",
            main_window::first_choice::test,
        ),
        ("the_page_reaches_the_hub", main_window::hub_page::test),
    ])
}
