use super::{Mode, configure, open_main, open_trusted};
use crate::{
    hub_host::{HubHost, HubPhase, tests::idle},
    onboarding::{
        FirstRun, Work,
        choice::{self, Choice},
    },
    window_security,
};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Context, Manager, WebviewWindow, Wry, utils::config::AppDirectoriesOverride,
};

// Reads what the built page shows. It never mounts or changes the page itself.
const DOM_SNAPSHOT: &str = r#"(() => {
  const radios = [...document.querySelectorAll('input[name="hub-mode"]')];
  const fieldset = document.querySelector('fieldset');
  const save = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith('Save choice'));
  const status = document.querySelector('.setup-screen__status')?.textContent || '';
  return {
    mounted: document.getElementById('root')?.childElementCount > 0 && radios.length === 2 && !!save,
    enabled: !!fieldset && !fieldset.disabled,
    noAlert: !document.querySelector('[role="alert"]'),
    initialReadReady: status.includes('You can change this choice.'),
    hubChecked: !!radios.find(x => x.value === 'hub')?.checked,
    connectChecked: !!radios.find(x => x.value === 'connect')?.checked,
    saveEnabled: !!save && !save.disabled,
    hubSaved: status.includes('This computer') && status.includes('Saved for this session'),
    connectSaved: status.includes('Connect to a hub') && status.includes('Saved for this session')
  };
})()"#;
// The review page's own script replaces its first text with this.
const REVIEW_SHOWN: &str = "document.querySelector('main')?.getAttribute('aria-busy') === 'false' && document.querySelector('main p')?.textContent === 'No review is open.'";

/// Saves the page's choice in the test's own profile and hands it to a host without a hub.
struct Choices(Choice, Arc<HubHost>);
impl FirstRun for Choices {
    fn select(self: Arc<Self>, mode: Mode) -> Work {
        Box::pin(async move { choice::select(&self.0, mode, |mode| self.1.start(mode)) })
    }
    fn open_setup(self: Arc<Self>) -> Work {
        Box::pin(async { Err("NATIVE_NO_SETUP") })
    }
}

#[derive(Default)]
struct Loaded {
    main: AtomicBool,
    review: AtomicBool,
}

fn stored(handle: &AppHandle<Wry>) -> Result<Choice, &'static str> {
    let folder = handle.path().app_local_data_dir();
    folder
        .map(|folder| Choice::in_folder(&folder))
        .map_err(|_| "NATIVE_PROFILE_FOLDER")
}

fn native_mode(handle: &AppHandle<Wry>) -> Result<Option<Mode>, &'static str> {
    let host = handle
        .try_state::<Arc<HubHost>>()
        .ok_or("NATIVE_STATE_MISSING")?;
    Ok(host.state().mode)
}

// The choice can change once the first one led to nothing, and this host starts no hub.
fn wait_failed(handle: &AppHandle<Wry>, deadline: Instant) -> Result<(), &'static str> {
    while !matches!(
        handle.state::<Arc<HubHost>>().state().hub,
        HubPhase::Failed(_)
    ) {
        remaining(deadline)?;
        thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

fn remaining(deadline: Instant) -> Result<Duration, &'static str> {
    deadline
        .checked_duration_since(Instant::now())
        .ok_or("NATIVE_SMOKE_DEADLINE")
}

// A script that runs while its page still loads returns nothing.
fn wait_loaded(page: &AtomicBool, deadline: Instant) -> Result<(), &'static str> {
    while !page.load(Ordering::Acquire) {
        remaining(deadline)?;
        thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

fn evaluate(
    window: &WebviewWindow<Wry>,
    script: &str,
    deadline: Instant,
) -> Result<Value, &'static str> {
    let (tx, rx) = mpsc::sync_channel(1);
    window
        .eval_with_callback(script, move |json| {
            let _ = tx.send(json);
        })
        .map_err(|_| "NATIVE_EVAL_SCHEDULE")?;
    let serialized = rx
        .recv_timeout(remaining(deadline)?)
        .map_err(|_| "NATIVE_EVAL_RESULT")?;
    serde_json::from_str(&serialized).map_err(|_| "NATIVE_EVAL_JSON")
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool) == Some(true)
}

fn wait_dom(
    window: &WebviewWindow<Wry>,
    deadline: Instant,
    predicate: impl Fn(&Value) -> bool,
) -> Result<(), &'static str> {
    loop {
        remaining(deadline)?;
        let snapshot = evaluate(window, DOM_SNAPSHOT, deadline)?;
        if predicate(&snapshot) {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn click(
    window: &WebviewWindow<Wry>,
    selector: &str,
    deadline: Instant,
) -> Result<(), &'static str> {
    let selector = serde_json::to_string(selector).map_err(|_| "NATIVE_SELECTOR")?;
    let script = format!(
        "(() => {{ const element=document.querySelector({selector}); if(!element || element.disabled) return false; element.click(); return true; }})()"
    );
    if evaluate(window, &script, deadline)? != Value::Bool(true) {
        return Err("NATIVE_CLICK_TARGET");
    }
    Ok(())
}

fn save(window: &WebviewWindow<Wry>, deadline: Instant) -> Result<(), &'static str> {
    let script = r#"(() => { const button=[...document.querySelectorAll('button')].find(x=>x.textContent.trim().startsWith('Save choice')); if(!button || button.disabled) return false; button.click(); return true; })()"#;
    if evaluate(window, script, deadline)? != Value::Bool(true) {
        return Err("NATIVE_SAVE_TARGET");
    }
    Ok(())
}

fn drive_modes(
    handle: &AppHandle<Wry>,
    loaded: &Loaded,
    deadline: Instant,
) -> Result<(), &'static str> {
    wait_loaded(&loaded.main, deadline)?;
    let main = handle
        .get_webview_window(window_security::MAIN_LABEL)
        .ok_or("NATIVE_MAIN_MISSING")?;
    wait_dom(&main, deadline, |v| {
        flag(v, "mounted")
            && flag(v, "enabled")
            && flag(v, "noAlert")
            && flag(v, "initialReadReady")
            && !flag(v, "hubChecked")
            && !flag(v, "connectChecked")
            && !flag(v, "saveEnabled")
    })?;
    if native_mode(handle)?.is_some() {
        return Err("NATIVE_INITIAL_MODE");
    }

    click(&main, r#"input[name="hub-mode"][value="hub"]"#, deadline)?;
    wait_dom(&main, deadline, |v| {
        flag(v, "hubChecked") && flag(v, "saveEnabled") && flag(v, "noAlert")
    })?;
    save(&main, deadline)?;
    wait_dom(&main, deadline, |v| {
        flag(v, "hubSaved") && !flag(v, "saveEnabled") && flag(v, "noAlert")
    })?;
    let choice = stored(handle)?;
    if native_mode(handle)? != Some(Mode::Hub) || choice.read() != Ok(Some(Mode::Hub)) {
        return Err("NATIVE_HUB_ACK");
    }
    wait_failed(handle, deadline)?;
    // The other choice needs this one forgotten first.
    choice.forget().map_err(|refusal| refusal.code())?;

    click(
        &main,
        r#"input[name="hub-mode"][value="connect"]"#,
        deadline,
    )?;
    wait_dom(&main, deadline, |v| {
        flag(v, "connectChecked") && flag(v, "saveEnabled") && flag(v, "noAlert")
    })?;
    save(&main, deadline)?;
    wait_dom(&main, deadline, |v| {
        flag(v, "connectSaved") && !flag(v, "saveEnabled") && flag(v, "noAlert")
    })?;
    if native_mode(handle)? != Some(Mode::Connect) || choice.read() != Ok(Some(Mode::Connect)) {
        return Err("NATIVE_CONNECT_ACK");
    }

    let review = open_trusted(handle).map_err(|_| "NATIVE_REVIEW_WINDOW")?;
    wait_loaded(&loaded.review, deadline)?;
    while evaluate(&review, REVIEW_SHOWN, deadline)? != Value::Bool(true) {
        thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

#[test]
#[ignore = "requires coordinated Windows native engine session and isolated compiled test profile"]
fn windows_engine_saves_both_modes_and_shows_the_review_page() {
    let deadline = Instant::now() + Duration::from_secs(30);
    let expected_id = std::env::var("DRAFTYAK_SHELL_SMOKE_ID").expect("NATIVE_TEST_ID_REQUIRED");
    assert!(expected_id.starts_with("com.draftyak.test.shell"));
    let expected_profile = PathBuf::from(
        std::env::var_os("DRAFTYAK_SHELL_SMOKE_PROFILE").expect("NATIVE_TEST_PROFILE_REQUIRED"),
    );
    assert!(expected_profile.is_absolute());
    let temp = std::env::temp_dir()
        .canonicalize()
        .expect("NATIVE_TEMP_RESOLVE");
    let profile = expected_profile
        .canonicalize()
        .expect("NATIVE_PROFILE_RESOLVE");
    assert!(profile.starts_with(&temp) && profile != temp);
    let parent = profile.parent().expect("NATIVE_PROFILE_PARENT");
    assert!(
        parent
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("draftyak-shell-"))
    );
    let marker: Value = serde_json::from_slice(
        &std::fs::read(parent.join(".draftyak-shell-smoke-owned.json"))
            .expect("NATIVE_OWNERSHIP_MARKER"),
    )
    .expect("NATIVE_OWNERSHIP_JSON");
    assert_eq!(
        marker.get("identifier").and_then(Value::as_str),
        Some(expected_id.as_str())
    );

    let mut context: Context<Wry> = tauri::generate_context!();
    assert_eq!(context.config().identifier, expected_id);
    assert!(
        matches!(&context.config().app.app_directories_override, Some(AppDirectoriesOverride::Root(root)) if root == &expected_profile)
    );
    let isolation =
        window_security::prepare_context(&mut context).expect("NATIVE_SECURITY_CONTEXT");
    let loaded = Arc::new(Loaded::default());
    let observe = loaded.clone();
    let setup_profile = expected_profile.clone();
    let host = Arc::new(idle());
    let chosen = host.clone();
    let app = configure(tauri::Builder::<Wry>::default().any_thread(), isolation)
        .manage(host)
        .on_page_load(move |webview, payload| {
            let page = if webview.label() == window_security::MAIN_LABEL {
                &observe.main
            } else {
                &observe.review
            };
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && window_security::may_navigate(webview.label(), payload.url())
            {
                page.store(true, Ordering::Release);
            }
        })
        .setup(move |app| {
            // Nothing may touch the owner's own folders, so check them before the first window opens.
            for (actual, expected) in [
                (app.path().app_config_dir()?, setup_profile.clone()),
                (app.path().app_data_dir()?, setup_profile.clone()),
                (app.path().app_local_data_dir()?, setup_profile.clone()),
                (app.path().app_cache_dir()?, setup_profile.join("caches")),
                (app.path().app_log_dir()?, setup_profile.join("logs")),
            ] {
                if actual != expected {
                    return Err("NATIVE_APP_DIRECTORY_MISMATCH".into());
                }
            }
            let choices = Choices(Choice::in_folder(&setup_profile), chosen);
            app.manage(Arc::new(choices) as Arc<dyn FirstRun>);
            open_main(app.handle())?;
            Ok(())
        })
        .build(context)
        .expect("NATIVE_APP_BUILD");

    let handle = app.handle().clone();
    let (result_tx, result_rx) = mpsc::sync_channel(1);
    let controller = thread::spawn(move || {
        let result = drive_modes(&handle, &loaded, deadline);
        let _ = result_tx.send(result);
        // A nonzero code, so that a fallback to process::exit can't look like a passing run.
        handle.exit(77);
    });
    let exit_code = app.run_return(|_, _| {});
    controller.join().expect("NATIVE_CONTROLLER_JOIN");
    assert_eq!(result_rx.try_recv().expect("NATIVE_RESULT"), Ok(()));
    assert_eq!(exit_code, 77);
}
