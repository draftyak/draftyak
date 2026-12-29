use std::{collections::BTreeMap, sync::Arc};

use super::{CLOSE, CONTINUE, WantedPanel};
use crate::{
    admin::{
        differing::Differing,
        panel::tests::{actions, press, ticked, timer, words},
    },
    approval::{
        admin_confirm::tests::{FakeHub, PIN},
        operation::{
            Asked, Kind,
            tests::{named, subject},
        },
        panel::{Next, Panel, Press},
    },
};

async fn open(hub: &FakeHub, asked: Asked) -> Result<WantedPanel, &'static str> {
    let client = Arc::new(hub.clone());
    WantedPanel::open(client, timer(hub), Differing::default(), asked).await
}

async fn opened(kind: Kind) -> (FakeHub, WantedPanel) {
    let hub = FakeHub::new().await;
    let panel = open(&hub, named(kind)).await.unwrap();
    (hub, panel)
}

fn ticks(names: &[&str]) -> Press {
    let checks = names.iter().map(|name| ((*name).to_owned(), true));
    Press {
        action: CONTINUE.to_owned(),
        checks: checks.collect::<BTreeMap<_, _>>(),
        ..Press::default()
    }
}

/// What the form says after a press that didn't lead on.
async fn problem(panel: &mut WantedPanel, press: Press) -> String {
    assert!(matches!(panel.press(press).await, Next::Again));
    panel.form().problem.unwrap()
}

/// The form of the operation that a press leads to.
async fn next(panel: &mut WantedPanel, press: Press) -> Box<dyn Panel> {
    match panel.press(press).await {
        Next::Open(next) => next,
        _ => panic!("no operation was made: {:?}", panel.form().problem),
    }
}

#[tokio::test]
async fn the_owner_ticks_the_rights_and_confirms_the_record_with_them() {
    let (hub, mut panel) = opened(Kind::DeviceCapabilities).await;
    let form = panel.form();
    assert_eq!(form.title, "Give a device more rights");
    assert_eq!(actions(&form), [CONTINUE, CLOSE]);
    assert!(ticked(&form).is_empty() && !form.waiting);
    for right in [
        "It may read mail and messages",
        "It may write drafts",
        "It may sort and archive",
        "It may approve sending and new devices",
        "It may change accounts, devices and settings",
    ] {
        assert!(words(&form).contains(right), "{right}");
    }

    let mut confirmation = next(&mut panel, ticks(&["organize", "read"])).await;
    let shown = words(&confirmation.form());
    assert!(shown.contains("sort and archive") && !shown.contains("write drafts"));
    confirmation.press(press("confirm", Some(PIN))).await;
    let state = hub.state();
    assert_eq!(state.effects.len(), 1);
    assert_eq!(state.effects[0]["kind"], "security.device-capabilities");
}

#[tokio::test]
async fn rights_that_can_not_be_given_are_explained_and_stay_ticked() {
    let (hub, mut panel) = opened(Kind::DeviceCapabilities).await;
    let none = problem(&mut panel, ticks(&[])).await;
    assert_eq!(none, "Tick at least one box.");
    assert_eq!(hub.state().routes, ["status"], "nothing is asked for it");

    for (code, words) in [
        ("STALE", "The device can't get exactly these rights."),
        ("NOT_FOUND", "The hub doesn't know this device any more."),
        ("INVALID_REQUEST", "This hub can't do this yet."),
        ("UNAVAILABLE", "The hub didn't answer."),
    ] {
        hub.state().refused = Some(("new-operation", code));
        let problem = problem(&mut panel, ticks(&["read", "admin"])).await;
        assert!(problem.starts_with(words), "{code}: {problem}");
        assert_eq!(ticked(&panel.form()), ["read", "admin"]);
    }

    hub.state().refused = None;
    hub.state().subject = Some(subject(Kind::DeviceCapabilities));
    let other = problem(&mut panel, ticks(&["read", "organize"])).await;
    assert!(other.starts_with("The hub answered with something else"));
    assert!(!hub.state().routes.contains(&"challenge"));
}

#[tokio::test]
async fn a_device_that_may_not_ask_for_it_sees_no_form() {
    let hub = FakeHub::new().await;
    hub.state().capabilities.retain(|held| *held != "admin");
    let refused = open(&hub, named(Kind::DeviceCapabilities)).await;
    assert_eq!(refused.err(), Some("DEVICE_CAPABILITY_MISSING"));

    let (_, mut panel) = opened(Kind::DeviceCapabilities).await;
    assert!(matches!(panel.press(press(CLOSE, None)).await, Next::Close));
}
