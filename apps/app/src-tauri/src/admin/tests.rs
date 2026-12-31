//! The ways into these forms for native code: `open`, the tray's `pairing_hub::open` and what
//! `install` joins together.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use serde_json::{Map, Value, json};
use tauri::{Manager, test::mock_app};

use super::{
    Reach, devices::tests::Listed, has_to_wait, install, open, open_slack_tokens,
    panel::tests::actions, removal, secrets, slack_tokens,
};
use crate::{
    approval::{
        admin_confirm::tests::START,
        desk::Desk,
        operation::{
            Asked, Kind,
            tests::{ACCOUNT, CANDIDATE, asked, named},
        },
        panel::{Block, Button, Form, Panel, Style},
        time::Clock,
    },
    clipboard::{Clipboard, tests::Board},
    pairing_hub::{self, PairingHub, tests::Pairing},
};

type Shown = Arc<Mutex<Vec<Box<dyn Panel>>>>;

fn titles(shown: &Shown) -> Vec<&'static str> {
    let shown = shown.lock().unwrap();
    shown.iter().map(|panel| panel.form().title).collect()
}

#[tokio::test]
async fn a_native_caller_opens_the_form_of_a_checked_operation() {
    let (hub, shown) = (Pairing::new().await, Shown::default());
    let (client, window) = (hub.clone(), shown.clone());
    let reach = Reach::new(
        move || Some(Arc::new(client.clone()) as Arc<dyn PairingHub>),
        move |panel| {
            window.lock().unwrap().push(panel);
            Ok(())
        },
    );
    let rights = Kind::DeviceCapabilities;
    for asked in [asked(Kind::DataBackup), asked(rights), named(rights)] {
        open(&reach, asked).await.unwrap();
    }
    let more = "Give a device more rights";
    assert_eq!(titles(&shown), ["Back up this hub", more, more]);
    let first = |at: usize| actions(&shown.lock().unwrap()[at].form())[0];
    assert_eq!(first(1), "confirm");
    assert_eq!(first(2), "continue", "the rights are asked for first");

    hub.hub.state().refused = Some(("new-operation", "FORBIDDEN"));
    let refused = open(&reach, asked(Kind::DataBackup)).await;
    assert_eq!(refused, Err("FORBIDDEN"));
    assert_eq!(titles(&shown).len(), 3, "no form without an operation");
}

#[tokio::test]
async fn the_form_for_slacks_tokens_needs_a_hub_that_lets_this_device_connect_accounts() {
    let (hub, shown) = (Pairing::new().await, Shown::default());
    let (client, window) = (hub.clone(), shown.clone());
    let reach = Reach::new(
        move || Some(Arc::new(client.clone()) as Arc<dyn PairingHub>),
        move |panel| {
            window.lock().unwrap().push(panel);
            Ok(())
        },
    );
    let flow = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
    open_slack_tokens(&reach, flow.to_owned()).await.unwrap();
    assert_eq!(titles(&shown), ["Enter Slack's two tokens"]);

    hub.hub.state().capabilities.clear();
    let refused = open_slack_tokens(&reach, flow.to_owned()).await;
    assert_eq!(refused, Err("DEVICE_CAPABILITY_MISSING"));
    assert_eq!(titles(&shown).len(), 1);
}

#[test]
fn a_form_for_a_secret_takes_the_place_of_a_finished_one_at_most() {
    let form = |secrets: &[&'static str], actions: &[&'static str], waiting| Form {
        title: "Test",
        blocks: secrets
            .iter()
            .map(|name| Block::Secret {
                name,
                label: "Test",
                hint: None,
                digits: false,
                max: 8,
            })
            .collect(),
        problem: None,
        buttons: actions
            .iter()
            .map(|action| Button {
                action,
                label: "Test",
                style: Style::Plain,
                enabled: true,
            })
            .collect(),
        waiting,
    };
    let secret = form(&["key", "pin"], &["confirm", "close"], true);
    let pin = form(&["pin"], &["confirm", "close"], true);
    let running = form(&[], &["close"], true);
    let asking = form(&[], &["again", "close"], false);
    let over = form(&[], &["close"], false);
    for shown in [&secret, &pin, &running, &asking] {
        assert!(has_to_wait(&secret, Some(shown)));
    }
    assert!(
        has_to_wait(&secret, None),
        "decided with the window's own lock"
    );
    assert!(!has_to_wait(&secret, Some(&over)));
    assert!(!has_to_wait(&pin, Some(&pin)) && !has_to_wait(&pin, None));
}

/// The browser test of the window's page draws these forms, each as the window answers it.
#[tokio::test]
async fn the_browser_test_loads_the_forms_for_secrets() {
    let (desk, clock) = (Desk::default(), Clock::new(START, Some("America/New_York")));
    let page = |path: &str| -> Value {
        let (_, body) = desk.page(path, &clock).unwrap();
        serde_json::from_slice(&body).unwrap()
    };
    let slack = slack_tokens::tests::examples().await;
    let mut forms = Map::new();
    for (name, panel) in slack.into_iter().chain(secrets::tests::examples().await) {
        desk.open(panel);
        let form = json!({"review": page("/review.json"), "clock": page("/clock.json")});
        forms.insert(name.to_owned(), form);
        desk.clear();
    }
    let forms = Value::Object(forms);
    let expected: Value = serde_json::from_str(include_str!("fixtures/secret-forms.json")).unwrap();
    assert!(forms == expected, "FIXTURE {forms}");
}

#[tokio::test]
async fn the_tray_opens_the_pairing_form_and_hears_why_not() {
    let (app, shown) = (mock_app(), Shown::default());
    assert_eq!(pairing_hub::open(app.handle()), Err("HUB_NOT_READY"));
    app.manage(Arc::new(Board::default()) as Arc<dyn Clipboard>);

    let (window, works) = (shown.clone(), Arc::new(AtomicBool::new(true)));
    let broken = works.clone();
    install(
        app.handle(),
        || None,
        move |_, panel| {
            if !works.load(Ordering::Relaxed) {
                return Err("PANEL_BUSY");
            }
            window.lock().unwrap().push(panel);
            Ok(())
        },
    );
    assert_eq!(pairing_hub::open(app.handle()), Ok(()));
    assert_eq!(titles(&shown), ["Pair a device"]);

    let reach = app.state::<Reach>().inner().clone();
    let backup = Asked::new("data.backup", &[], None).unwrap();
    assert_eq!(open(&reach, backup).await, Err("HUB_NOT_READY"));

    broken.store(false, Ordering::Relaxed);
    assert_eq!(pairing_hub::open(app.handle()), Err("PANEL_BUSY"));
}

#[tokio::test]
async fn the_form_that_removes_a_device_opens_for_the_listed_one_alone() {
    let (hub, shown) = (Listed::new().await, Shown::default());
    let window = shown.clone();
    let reach = Reach::new(
        || None,
        move |panel| {
            if window.lock().unwrap().len() == 1 {
                return Err("PANEL_BUSY");
            }
            window.lock().unwrap().push(panel);
            Ok(())
        },
    );
    let open = |id: &str| removal::open(Arc::new(hub.clone()), reach.clone(), id.to_owned());
    assert_eq!(open(ACCOUNT).await, Err("NOT_FOUND"));
    assert_eq!(open(CANDIDATE).await, Ok(()));
    assert_eq!(titles(&shown), ["Remove a device's access"]);
    assert_eq!(open(CANDIDATE).await, Err("PANEL_BUSY"));
}

#[cfg(feature = "desktop")]
#[test]
fn the_trays_entry_opens_the_pairing_beside_the_event_loop() {
    let (app, (sender, shown)) = (mock_app(), std::sync::mpsc::channel());
    app.manage(Arc::new(Board::default()) as Arc<dyn Clipboard>);
    install(
        app.handle(),
        || None,
        move |_, panel| {
            let own = std::thread::current().name().map(str::to_owned);
            let _ = sender.send((panel.form().title, own));
            Ok(())
        },
    );
    crate::tray::native::open_pairing(app.handle());
    let opened = shown.recv_timeout(std::time::Duration::from_secs(10));
    assert_eq!(opened, Ok(("Pair a device", Some("window".to_owned()))));
}
