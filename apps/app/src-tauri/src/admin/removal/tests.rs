//! The form against a hub in memory, and its request over a real pinned connection.

use std::sync::Arc;

use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};

use super::{REMOVE, RemovalPanel};
use crate::{
    admin::{
        devices::tests::{Listed, PENDING, device},
        panel::{
            CLOSE, PIN as FIELD,
            tests::{actions, fields, press, words},
        },
    },
    approval::{
        admin_confirm::{
            Approver,
            tests::{PIN, START},
        },
        operation::tests::{CANDIDATE, OWNER},
        panel::{Form, Next, Panel, Style},
        time::Clock,
    },
    transport_adapter::{
        HubClient,
        tests::{DEVICE, PROFILE, hub::HubKey, opened as opened_trust, paired},
    },
};

const LAPTOP: &str = CANDIDATE;
const WRONG: &str = "135790";

async fn open(hub: &Listed, id: &str) -> Result<RemovalPanel, &'static str> {
    let clock = Clock::new(START, Some("America/New_York"));
    RemovalPanel::open(Arc::new(hub.clone()), clock, id).await
}

async fn opened(id: &str) -> (Listed, RemovalPanel) {
    let hub = Listed::new().await;
    let panel = open(&hub, id).await.unwrap();
    (hub, panel)
}

async fn pressed(panel: &mut RemovalPanel, action: &str, pin: Option<&str>) -> Form {
    assert!(matches!(panel.press(press(action, pin)).await, Next::Again));
    panel.form()
}

/// A form that has nothing left to decide.
#[track_caller]
fn assert_over(form: &Form, says: &str) {
    assert!(words(form).contains(says), "{}", words(form));
    assert_eq!(actions(form), [CLOSE]);
    assert!(fields(form).is_empty() && form.problem.is_none());
}

#[tokio::test]
async fn a_lost_device_is_shown_from_the_hubs_list_and_removed_once_with_the_pin() {
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.side().approved = 3;
    let form = panel.form();
    assert_eq!(form.title, "Remove a device's access");
    assert_eq!(actions(&form), [CLOSE, REMOVE]);
    assert_eq!(form.buttons[1].style, Style::Danger);
    assert_eq!(fields(&form), [FIELD]);
    let hash = "bbbb ".repeat(16);
    for shown in [
        "can't read, approve or send anything",
        "your other devices keep working",
        r#""value":["Test laptop"],"note":"The device chose this name. It proves nothing.""#,
        "read mail and messages, write drafts, sort and archive, approve sending and new devices, \
         change accounts, devices and settings",
        hash.trim_end(),
        "Fingerprint of its approval key",
        r#""value":["Sunday 18 October 2026, 13:00"],"note":"UTC-04:00, America/New_York""#,
        LAPTOP,
        "This can't be undone.",
    ] {
        assert!(words(&form).contains(shown), "{shown}: {}", words(&form));
    }
    assert!(!words(&form).contains("computer that you're using"));
    assert_eq!(hub.asked("device-revocation"), 0);
    assert_eq!(hub.asked("recovery-status"), 0);

    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This device has no access any more.");
    assert!(words(&done).contains("3 messages that were approved on it need your approval again."));
    // The same button again finds nothing to do.
    let still = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_eq!(words(&still), words(&done));
    assert_eq!(hub.asked("device-revocation"), 1);
    assert_eq!(hub.side().pages.len(), 1);
    assert!(matches!(panel.press(press(CLOSE, None)).await, Next::Close));
}

#[tokio::test]
async fn the_count_of_messages_is_said_in_words() {
    for (approved, says) in [
        (0, "No message needs your approval again."),
        (
            1,
            "1 message that was approved on it needs your approval again.",
        ),
    ] {
        let (hub, mut panel) = opened(LAPTOP).await;
        hub.side().approved = approved;
        let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
        assert_over(&done, says);
    }
}

#[tokio::test]
async fn a_name_can_not_look_like_the_form() {
    let hub = Listed::new().await;
    let name = "<b>\u{202e}Remove\u{2066}</b>\n\nThis can't be undone\u{200b}";
    hub.change(LAPTOP, "name", json!(name));
    let mut panel = open(&hub, LAPTOP).await.unwrap();
    let wanted = r#"["<b>",{"mark":"U+202E","times":1},"Remove",{"mark":"U+2066","times":1},"</b>",{"mark":"U+000A","times":2},"This can't be undone",{"mark":"U+200B","times":1}]"#;
    assert!(
        words(&panel.form()).contains(wanted),
        "{}",
        words(&panel.form())
    );
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert!(words(&done).contains(wanted), "{}", words(&done));
}

#[tokio::test]
async fn a_wrong_pin_removes_nothing_and_too_many_lock_it() {
    let (hub, mut panel) = opened(LAPTOP).await;
    for pin in [None, Some("12345"), Some("48291x"), Some("\u{0664}82913")] {
        let form = pressed(&mut panel, REMOVE, pin).await;
        assert_eq!(form.problem.as_deref(), Some("A PIN has 6 to 64 digits."));
    }
    assert_eq!(hub.asked("device-revocation"), 0, "nothing goes out for it");

    for _ in 0..4 {
        let form = pressed(&mut panel, REMOVE, Some(WRONG)).await;
        assert_eq!(form.problem.as_deref(), Some("That PIN isn't right."));
        assert_eq!(actions(&form), [CLOSE, REMOVE]);
        assert!(!words(&form).contains(WRONG), "a typed PIN is shown");
    }
    for pin in [WRONG, PIN] {
        let form = pressed(&mut panel, REMOVE, Some(pin)).await;
        let problem = form.problem.unwrap();
        assert!(problem.contains("locked"), "{problem}");
        assert!(problem.contains("on every device count"), "{problem}");
    }
    let devices = hub.side().devices.clone();
    assert!(devices.iter().all(|device| device["revoked"] == false));

    let (_, mut panel) = opened(LAPTOP).await;
    pressed(&mut panel, REMOVE, Some(WRONG)).await;
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This device has no access any more.");
}

#[tokio::test]
async fn a_device_without_access_already_is_said_to_have_none() {
    let hub = Listed::new().await;
    hub.revoke(LAPTOP).unwrap();
    let panel = open(&hub, LAPTOP).await.unwrap();
    assert_over(&panel.form(), "This device had no access any more.");

    // Another device was quicker, while this form was open.
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.revoke(LAPTOP).unwrap();
    let gone = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&gone, "This device had no access any more.");
    assert_eq!(hub.asked("device-revocation"), 1);
}

#[tokio::test]
async fn a_device_that_waits_to_be_confirmed_can_be_turned_away() {
    let (_, mut panel) = opened(PENDING).await;
    let form = panel.form();
    assert!(words(&form).contains("nobody can confirm it any more"));
    assert!(words(&form).contains(r#""label":"Rights now","value":["None"]"#));
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This device has no access any more.");
}

#[tokio::test]
async fn this_computer_is_named_as_such_before_and_after() {
    let (hub, mut panel) = opened(DEVICE).await;
    let form = words(&panel.form());
    assert!(form.contains("the computer that you're using now"));
    // The hub's own computer can't come back, and this form doesn't know where the hub runs.
    assert!(form.contains("If the hub runs on it, it can never be paired with the hub again."));
    assert!(form.contains("This can't be undone.") && !form.contains("To use the device again"));
    assert_eq!(hub.asked("recovery-status"), 0);
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(
        &done,
        "This computer has no access to the hub any more. You can pair it again, unless the hub \
         runs on it.",
    );
}

#[tokio::test]
async fn the_last_device_that_can_approve_goes_only_during_a_recovery() {
    let hub = Listed::new().await;
    hub.revoke(LAPTOP).unwrap();
    let mut panel = open(&hub, DEVICE).await.unwrap();
    assert_over(&panel.form(), "This is the only device that can approve");
    pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_eq!(hub.asked("device-revocation"), 0);

    // A device that only reads doesn't help.
    hub.side()
        .devices
        .push(device("01JAZ3W3B6Q8M2V0G5T9K4X7RX", "Reader", &["read"]));
    let panel = open(&hub, DEVICE).await.unwrap();
    assert_over(&panel.form(), "This is the only device that can approve");

    hub.side().recovering = true;
    let mut panel = open(&hub, DEVICE).await.unwrap();
    let form = panel.form();
    for said in [
        "This is the computer that you're using now. Afterwards it can't open this hub.",
        "only the recovery that is running now can let a device in again",
    ] {
        assert!(words(&form).contains(said), "{said}: {}", words(&form));
    }
    assert!(!words(&form).contains("another of your devices"));
    assert_eq!(fields(&form), [FIELD]);
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This computer has no access to the hub any more.");

    // Without an answer about the recovery nothing is claimed about it.
    let hub = Listed::new().await;
    hub.revoke(LAPTOP).unwrap();
    hub.hub.state().refused = Some(("recovery-status", "HUB_UNREACHABLE"));
    assert_eq!(open(&hub, DEVICE).await.err(), Some("HUB_UNREACHABLE"));
}

#[tokio::test]
async fn nothing_opens_without_the_device_or_the_right() {
    let hub = Listed::new().await;
    assert_eq!(open(&hub, OWNER).await.err(), Some("NOT_FOUND"));
    for missing in ["approve", "admin"] {
        let hub = Listed::new().await;
        hub.hub.state().capabilities.retain(|held| *held != missing);
        let refused = open(&hub, LAPTOP).await.err();
        assert_eq!(refused, Some("DEVICE_CAPABILITY_MISSING"), "{missing}");
        assert!(hub.side().pages.is_empty(), "the list isn't asked for");
    }
    let hub = Listed::new().await;
    hub.hub.state().confirmed = false;
    let refused = open(&hub, LAPTOP).await.err();
    assert_eq!(refused, Some("DEVICE_NOT_CONFIRMED"));

    let hub = Listed::new().await;
    hub.change(LAPTOP, "spkiSha256", json!("b"));
    let refused = open(&hub, LAPTOP).await.err();
    assert_eq!(refused, Some("HUB_ANSWER_INVALID"));
}

#[tokio::test]
async fn a_right_lost_in_the_meantime_ends_the_form() {
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().capabilities = vec!["read", "admin"];
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&form, "The hub refused this, and nothing was changed.");
    assert_eq!(hub.side().devices[1]["revoked"], false);

    // The other approving device went first, and this one is now the last.
    let (hub, mut panel) = opened(DEVICE).await;
    hub.revoke(LAPTOP).unwrap();
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&form, "no other device could approve afterwards");
    assert_eq!(hub.side().devices[0]["revoked"], false);

    let (hub, mut panel) = opened(LAPTOP).await;
    hub.side().devices.remove(1);
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&form, "The hub didn't remove this device.");
}

#[tokio::test]
async fn a_hub_that_can_not_remove_devices_yet_is_not_said_to_have_lost_one() {
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().refused = Some(("device-revocation", "NOT_FOUND"));
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(
        &form,
        "The hub didn't remove this device. It may not be able to do that yet.",
    );
    assert_eq!(hub.side().devices[1]["revoked"], false);

    let hub = Listed::new().await;
    hub.revoke(LAPTOP).unwrap();
    hub.hub.state().refused = Some(("recovery-status", "NOT_FOUND"));
    let panel = open(&hub, DEVICE).await.unwrap();
    assert_over(&panel.form(), "This is the only device that can approve");
}

#[tokio::test]
async fn after_a_lost_answer_the_list_tells_and_nothing_goes_out_again() {
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().lost = Some(("device-revocation", true));
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This device has no access any more.");
    assert!(words(&done).contains("The hub's answer got lost"));
    assert_eq!(hub.asked("device-revocation"), 1);

    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().lost = Some(("device-revocation", false));
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&form, "its list still shows this device as before");
    pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_eq!(hub.asked("device-revocation"), 1);

    // The hub's own deadline passed while it was still working.
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().refused = Some(("device-revocation", "UNAVAILABLE"));
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&form, "its list still shows this device as before");
    assert_eq!(hub.asked("device-revocation"), 1);
}

#[tokio::test]
async fn after_a_lost_answer_an_unreadable_list_leaves_it_open() {
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().lost = Some(("device-revocation", true));
    hub.hub.state().refused = Some(("pageDevices", "HUB_UNREACHABLE"));
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(
        &form,
        "it isn't certain whether this device still has access",
    );

    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().lost = Some(("device-revocation", true));
    hub.hub.state().refused = Some(("status", "FORBIDDEN"));
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(
        &form,
        "it isn't certain whether this device still has access",
    );

    // The hub lets this computer in no more, which is just what was asked for.
    let (hub, mut panel) = opened(DEVICE).await;
    hub.hub.state().lost = Some(("device-revocation", true));
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This computer has no access to the hub any more.");
}

#[tokio::test]
async fn a_hub_that_restarts_is_asked_again_by_the_same_form() {
    let (hub, mut panel) = opened(LAPTOP).await;
    hub.hub.state().refused = Some(("device-revocation", "HUB_UNREACHABLE"));
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_eq!(form.problem.as_deref(), Some("The hub didn't answer."));
    assert_eq!(actions(&form), [CLOSE, REMOVE]);
    hub.hub.restart();
    hub.hub.state().refused = None;
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(&done, "This device has no access any more.");
}

#[tokio::test]
async fn a_closed_form_removes_nothing() {
    let (hub, mut panel) = opened(LAPTOP).await;
    panel.closed();
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert!(form.blocks.is_empty());
    assert_eq!(hub.asked("device-revocation"), 0);
}

#[tokio::test]
async fn the_removal_goes_over_the_pinned_connection_once() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let script = json!([
        {"text": json!({"revoked": true, "reapproval": 2}).to_string()},
        {"drop": true},
        {"drop": true},
    ]);
    let (peer, _) = paired(&records, PROFILE, &key, script).await;
    let client = Arc::new(HubClient::new(opened_trust(&records, PROFILE).await));
    let hub = Listed::new().await;
    let mut panel = open(&hub, LAPTOP).await.unwrap();
    panel.hub = client.clone();
    let done = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(
        &done,
        "2 messages that were approved on it need your approval again.",
    );
    let request = peer.event("request");
    assert_eq!(request["method"], "POST");
    assert_eq!(request["path"], "/device/v1/devices/revoke");
    let body = format!(r#"{{"device":"{LAPTOP}","pin":"{PIN}"}}"#);
    assert_eq!(request["body"], body);

    let mut panel = open(&hub, LAPTOP).await.unwrap();
    panel.hub = client.clone();
    let form = pressed(&mut panel, REMOVE, Some(PIN)).await;
    assert_over(
        &form,
        "it isn't certain whether this device still has access",
    );
    let paths: Vec<Value> = (0..2)
        .map(|_| peer.event("request")["path"].clone())
        .collect();
    assert_eq!(paths, ["/device/v1/devices/revoke", "/device/v1/status"]);
    assert!(client.names().is_ok());
    let seen = peer.stop();
    assert_eq!((seen.requests, seen.unexpected), (3, 0));
}
