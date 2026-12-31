use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    sync::Arc,
    thread,
    time::Duration,
};

use draftyak_desktop::{
    device_store::DeviceStore,
    hub_child::wire::StartFrame,
    hub_host::{HubHost, OnReady, Parts},
    onboarding::{
        FirstRun, Work,
        choice::{self, Choice},
    },
    shell::{self, Mode},
    sidecar::{Policy, StartMaterialUnavailable},
    window_security::MAIN_LABEL,
};
use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, WebviewWindow, Wry};

use super::{Profile, evaluate, until};

const NO_HUB: &str = "DYTEST_NO_HUB";

const PAGE: &str = r#"(() => {
	const modes = [...document.querySelectorAll('input[name="hub-mode"]')];
	const save = document.querySelector("button.setup-screen__save");
	return {
		title: [...document.querySelectorAll("h1, h2")].at(-1)?.textContent,
		modes: modes.filter((x) => !x.matches(":disabled")).map((x) => x.value),
		chosen: modes.filter((x) => x.checked).map((x) => x.value),
		saves: save?.textContent.startsWith("Save choice") === true && !save.disabled,
		alerts: document.querySelectorAll("[role=alert]").length,
		codes: [...document.querySelectorAll("code")].map((x) => x.textContent),
	};
})()"#;
const EMPTY_REVIEW: &str = r#"
	document.querySelector("main")?.getAttribute("aria-busy") === "false"
		&& document.querySelector("main p")?.textContent === "No review is open."
"#;

/// Keeps the page's choice in the test's own profile and gives it to a host whose hub can't start.
struct Choices(Choice, Arc<HubHost>);

impl FirstRun for Choices {
    fn select(self: Arc<Self>, mode: Mode) -> Work {
        Box::pin(async move { choice::select(&self.0, mode, |mode| self.1.start(mode)) })
    }

    fn open_setup(self: Arc<Self>) -> Work {
        Box::pin(async { Err("DYTEST_NO_SETUP") })
    }

    fn open_restore(self: Arc<Self>) -> Work {
        Box::pin(async { Err("DYTEST_NO_RESTORE") })
    }
}

fn host() -> HubHost {
    let records = TestStore::new();
    let parts = Parts {
        store: Box::new(move || records.open("dytest-client").map(DeviceStore::from)),
        launch: Box::new(|| Err(NO_HUB)),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: Duration::from_secs(3600),
    };
    let material = || Ok::<_, StartMaterialUnavailable>(StartFrame::new(&[1; 32], &[1; 16], None));
    let on_ready: OnReady = Box::new(|_, _| Box::pin(async { Ok(()) }));
    HubHost::new(parts, Box::new(material), on_ready).unwrap()
}

/// Waits until the page shows `expected` and nothing else that this test looks at.
fn shows(window: &WebviewWindow<Wry>, what: &str, expected: &Value) {
    let mut last = Value::Null;
    until(what, || {
        let page = evaluate(window, PAGE);
        if page != last {
            println!("{what}: {page}");
            last = page.clone();
        }
        (page == *expected).then_some(())
    });
}

fn press(window: &WebviewWindow<Wry>, find: &str) {
    let script = format!("(() => {{ const found = {find}; found?.click(); return !!found; }})()");
    assert_eq!(evaluate(window, &script), Value::Bool(true), "{find}");
}

fn choose(window: &WebviewWindow<Wry>, mode: &str) {
    let choices = |chosen: &[&str]| {
        json!({
            "title": "Where will your hub run?", "modes": ["hub", "connect"], "chosen": chosen,
            "saves": !chosen.is_empty(), "alerts": 0, "codes": []
        })
    };
    shows(window, "the open choice", &choices(&[]));
    press(
        window,
        &format!("document.querySelector('input[name=\"hub-mode\"][value=\"{mode}\"]')"),
    );
    shows(window, "the new choice", &choices(&[mode]));
    press(
        window,
        "document.querySelector('button.setup-screen__save')",
    );
}

fn drive(app: &AppHandle<Wry>, folder: &Path) {
    let host = app.state::<Arc<HubHost>>();
    let chosen = || (host.state().mode, Choice::in_folder(folder).read());
    // The page follows the host, which takes another choice a moment before the file has it.
    let kept = |mode: Mode| {
        until("the kept choice", || {
            (chosen() == (Some(mode), Ok(Some(mode)))).then_some(())
        });
    };
    let main = until("the main window", || app.get_webview_window(MAIN_LABEL));
    let status = |title: &str, codes: &[&str]| {
        json!({
            "title": title, "modes": [], "chosen": [], "saves": false,
            "alerts": codes.len(), "codes": codes
        })
    };

    assert_eq!(chosen(), (None, Ok(None)));
    choose(&main, "hub");
    shows(
        &main,
        "the failed start",
        &status("Your hub didn't start", &[NO_HUB]),
    );
    kept(Mode::Hub);

    press(
        &main,
        "[...document.querySelectorAll('button')].find((x) => x.textContent === 'Choose again where your hub runs')",
    );
    choose(&main, "connect");
    shows(
        &main,
        "the way to the other hub",
        &status("Connect to your hub", &[]),
    );
    kept(Mode::Connect);

    let review = shell::open_trusted(app).unwrap();
    until("the empty approval window", || {
        (evaluate(&review, EMPTY_REVIEW) == Value::Bool(true)).then_some(())
    });
    review.close().unwrap();
    main.close().unwrap();
}

/// The built page, the shell's commands and the file of the choice together.
pub fn test() {
    let profile = Profile::new();
    let (context, isolation) = profile.context("com.draftyak.test.choice");
    let folder = profile.0.clone();
    let host = Arc::new(host());
    let app = shell::configure(tauri::Builder::<Wry>::default(), isolation)
        .manage(host.clone())
        .setup(move |app| {
            // Nothing may touch the owner's own folders, so this comes before the first window.
            let paths = app.path();
            for (actual, expected) in [
                (paths.app_config_dir()?, folder.clone()),
                (paths.app_data_dir()?, folder.clone()),
                (paths.app_local_data_dir()?, folder.clone()),
                (paths.app_cache_dir()?, folder.join("caches")),
                (paths.app_log_dir()?, folder.join("logs")),
            ] {
                assert_eq!(actual, expected);
            }
            let choices = Choices(Choice::in_folder(&folder), host);
            app.manage(Arc::new(choices) as Arc<dyn FirstRun>);
            shell::open_main(app.handle())?;
            Ok(())
        })
        .build(context)
        .unwrap();
    let (handle, folder) = (app.handle().clone(), profile.0.clone());
    let driver = thread::spawn(move || {
        let driven = catch_unwind(AssertUnwindSafe(|| drive(&handle, &folder)));
        if driven.is_err() {
            handle.exit(77);
        }
        driven.is_ok()
    });
    app.run_return(|_, _| {});
    assert!(driver.join().unwrap());
    profile.remove();
}
