use std::fs;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::utils::config::AppDirectoriesOverride;
use tauri::{AppHandle, Context, Manager, WebviewWindow, Wry};

use super::icon::{self, OPEN, QUIT, on_menu};
use super::start;
use crate::autostart::tests::Folder;
use crate::autostart::{Autostart, Blocked};
use crate::own_process::in_own_process;
use crate::profile::ProfileChoice;
use crate::quit::native::serve;
use crate::quit::site::{LABEL, Site};
use crate::shell;
use crate::shutdown::native::on_event;
use crate::tray::hub::HubState;
use crate::tray::tests::{FakeHub, answer, item, summary};
use crate::tray::view::{Awake, Facts, view};
use crate::window_security::{MAIN_LABEL, prepare_context};

const WAIT: Duration = Duration::from_secs(30);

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

/// Waits until the Quit window shows a page this script accepts.
fn quit_window(app: &AppHandle<Wry>, accepts: &str) -> WebviewWindow<Wry> {
    until(accepts, || {
        app.get_webview_window(LABEL)
            .filter(|window| evaluate(window, accepts) == Value::Bool(true))
    })
}

fn gone(app: &AppHandle<Wry>, label: &str) {
    until("closing a window", || {
        app.get_webview_window(label).is_none().then_some(())
    });
}

const LIST: &str = "document.querySelectorAll('tbody tr').length === 2 \
    && document.activeElement.textContent === 'Keep running'";

/// Everything a user can do with the tray and the Quit window, up to the choice that ends the app.
fn drive(app: &AppHandle<Wry>, hub: &FakeHub) {
    let main = until("the main window", || app.get_webview_window(MAIN_LABEL));
    until("the icon in the shell", || {
        let (sender, place) = mpsc::channel();
        let look = move || {
            let _ = sender.send(icon::with(|tray| tray.icon.rect()).flatten());
        };
        app.run_on_main_thread(look).unwrap();
        place.recv_timeout(WAIT).unwrap()
    });
    main.close().unwrap();
    gone(app, MAIN_LABEL);
    thread::sleep(Duration::from_millis(500));
    assert!(app.get_webview_window(LABEL).is_none(), "nothing to ask");
    on_menu(app, OPEN);
    until("the main window again", || {
        app.get_webview_window(MAIN_LABEL)
    });

    on_menu(app, QUIT);
    let window = quit_window(app, LIST);
    let page = window.url().unwrap();
    evaluate(
        &window,
        "location.href = 'https://tauri.localhost/index.html'",
    );
    evaluate(&window, "location.href = '/quit.css'");
    thread::sleep(Duration::from_millis(500));
    assert_eq!(window.url().unwrap(), page, "it goes nowhere else");
    let keep = "document.querySelector('#keep button').click()";
    evaluate(&window, keep);
    gone(app, LABEL);

    on_menu(app, QUIT);
    let escape = "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))";
    evaluate(&quit_window(app, LIST), escape);
    gone(app, LABEL);

    on_menu(app, QUIT);
    quit_window(app, LIST).close().unwrap();
    gone(app, LABEL);
    assert!(app.get_webview_window(MAIN_LABEL).is_some());
    assert!(
        hub.calls
            .lock()
            .unwrap()
            .iter()
            .all(|call| call == "summary")
    );

    on_menu(app, QUIT);
    let window = quit_window(app, LIST);
    hub.answer(&answer('b', &[item(2)], 1, 0));
    let anyway = "document.querySelector('form:not(#keep) button').click()";
    evaluate(&window, anyway);
    let window = quit_window(
        app,
        "document.querySelectorAll('tbody tr').length === 1 \
         && !!document.querySelector('[role=alert]')",
    );
    evaluate(&window, anyway);
}

#[test]
#[ignore = "shows a tray icon and windows on this desktop for a few seconds"]
fn the_tray_and_the_quit_window_work_on_the_real_engine() {
    in_own_process(tray_and_quit);
}

fn tray_and_quit() {
    let folder = Folder::new();
    let profile = folder.join("profile");
    let mut context: Context<Wry> = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = "com.draftyak.test.tray".into();
    config.app.app_directories_override = Some(AppDirectoriesOverride::Root(profile.clone()));
    let isolation = prepare_context(&mut context).unwrap();
    let site = Arc::new(Site::default());
    let hub = FakeHub::new(&answer('a', &[item(0), item(1)], 2, 1));
    let builder = tauri::Builder::<Wry>::default().any_thread();
    let builder = serve(builder, &isolation, site.clone());
    let own = hub.clone();
    let app = shell::configure(builder, isolation)
        .setup(move |app| {
            assert!(app.path().app_cache_dir()?.starts_with(&profile));
            let mut tray = icon::open(app.handle())?;
            let facts = Facts {
                hub: HubState::Running,
                summary: Some(summary(&answer('a', &[item(0)], 1, 0))),
                awake: Awake::NotAsked,
                pause_failed: false,
                autostart: Autostart::new(Err(Blocked::Path), Default::default()).shown(),
            };
            let mut shown = view(&facts);
            shown.next = "you & me".into();
            tray.show(&shown);
            let seen = icon::with(|tray| {
                assert_eq!(tray.next.text(), "you && me");
                assert_eq!(tray.pause.text(), "Pause sync");
                assert!(tray.pause.is_enabled() && !tray.autostart.is_enabled());
            });
            assert!(seen.is_some());
            icon::close();
            assert!(icon::with(|_| ()).is_none());
            let choice = ProfileChoice::Default;
            shell::open_main(app.handle())?;
            start(app.handle(), &choice, own, site)?;
            Ok(())
        })
        .build(context)
        .unwrap();
    let handle = app.handle().clone();
    let seen = hub.clone();
    let driver = thread::spawn(move || {
        let driven = catch_unwind(AssertUnwindSafe(|| drive(&handle, &seen)));
        if driven.is_err() {
            handle.exit(77);
        }
        driven.is_ok()
    });
    let code = app.run_return(|app, event| on_event(app, &event));
    assert!(driver.join().unwrap());
    assert_eq!(code, 0);
    assert_eq!(hub.calls.lock().unwrap().last().unwrap(), "stop 10");
    until("WebView2 to let go of the profile", || {
        let profile = folder.join("profile");
        (!profile.exists() || fs::remove_dir_all(profile).is_ok()).then_some(())
    });
}
