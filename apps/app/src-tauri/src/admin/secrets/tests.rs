use std::{sync::Arc, time::Duration};

use draftyak_protocol::{hash::jcs_sha256, jcs, sign::base64url_encode};
use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::{KEY, NEW_PIN, NEW_PIN_AGAIN};
use crate::{
    admin::{
        differing::Differing,
        panel::{
            AGAIN, AdminPanel, CLOSE, PIN as FIELD, Timer,
            tests::{actions, dump, fields, press, timer, twice, words},
        },
    },
    approval::{
        admin_confirm::{
            Halt, confirm, hand_over, propose,
            tests::{FakeHub, PIN, START},
        },
        desk::Desk,
        operation::{
            Kind,
            tests::{OWNER, asked, subject},
        },
        panel::{Form, Next, Panel, Press},
        secret::Secret,
        time::Clock,
    },
    transport_adapter::{
        HubClient,
        tests::{DEVICE, PROFILE, hub::HubKey, opened as trusted, paired},
    },
};

const VALUE: &str = "DYTEST-key-0123456789";
const CONFIRM: &str = "confirm";

async fn opened(kind: Kind) -> (FakeHub, AdminPanel) {
    let hub = FakeHub::new().await;
    let (client, differing) = (Arc::new(hub.clone()), Differing::default());
    let panel = AdminPanel::open(client, timer(&hub), differing, asked(kind))
        .await
        .unwrap();
    (hub, panel)
}

fn filled(values: &[(&str, &str)], pin: &str) -> Press {
    let mut press = press(CONFIRM, Some(pin));
    for (name, value) in values {
        let value = Zeroizing::new((*value).to_owned());
        press.typed.insert((*name).to_owned(), value);
    }
    press
}

async fn pressed(panel: &mut AdminPanel, press: Press) -> Form {
    assert!(matches!(panel.press(press).await, Next::Again));
    let form = panel.form();
    assert_hidden(&format!("{}{form:?}", words(&form)));
    form
}

async fn store(panel: &mut AdminPanel, key: &str, pin: &str) -> Form {
    pressed(panel, filled(&[(KEY, key)], pin)).await
}

/// The form for a key, the same once the hub has the key, and the form for a new PIN.
#[cfg(feature = "desktop-tests")]
pub(crate) async fn examples() -> [(&'static str, Box<dyn Panel>); 3] {
    let (_, key) = opened(Kind::ToolSecretSet).await;
    let (_, mut held) = opened(Kind::ToolSecretSet).await;
    store(&mut held, VALUE, "135790").await;
    let (_, pin) = opened(Kind::PinChange).await;
    [
        ("providerKey", Box::new(key)),
        ("providerKeyHeld", Box::new(held)),
        ("pinChange", Box::new(pin)),
    ]
}

/// No part of the value may be in anything that is shown or printed.
#[track_caller]
fn assert_hidden(text: &str) {
    assert!(!text.contains("DYTEST"), "{text}");
}

fn asks_for_both(form: &Form) -> bool {
    fields(form) == [KEY, FIELD] && actions(form) == [CONFIRM, CLOSE]
}

#[tokio::test]
async fn a_key_reaches_the_hub_once_before_the_confirmation_and_is_shown_nowhere() {
    let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
    let form = panel.form();
    assert_eq!(form.title, "Store a provider's key");
    assert!(asks_for_both(&form) && form.waiting);
    for said in [
        "My provider",
        "https://api.example.test/v1/messages",
        "Your hub stores this key, encrypted",
        "This request ends at 13:02:00.",
    ] {
        assert!(words(&form).contains(said), "{said}");
    }

    let done = store(&mut panel, VALUE, PIN).await;
    assert!(words(&done).contains("The hub stored the key, encrypted."));
    assert_eq!(actions(&done), [CLOSE]);
    store(&mut panel, VALUE, PIN).await;
    let state = hub.state();
    assert_eq!(state.secrets, [VALUE]);
    assert_eq!(
        state.routes[3..],
        [
            "operation-review",
            "operation-secret",
            "operation-review",
            "challenge",
            "admin"
        ]
    );
    assert_eq!(state.effects.len(), 1);
    assert_hidden(&state.effects[0].to_string());
}

#[tokio::test]
async fn what_can_not_be_a_key_never_leaves_this_computer() {
    let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
    let asked = hub.state().routes.len();
    for (key, pin, said) in [
        ("", PIN, "The key is missing."),
        (
            "DYTEST key",
            PIN,
            "There is a space or a line break in the key.",
        ),
        (
            "DYTEST-key\n",
            PIN,
            "There is a space or a line break in the key.",
        ),
        (
            "DYTEST-k\u{435}y",
            PIN,
            "There is a character in the key that can't be part of it.",
        ),
        (&"k".repeat(8193), PIN, "The key is too long."),
        (VALUE, "12345", "Your PIN has 6 to 64 digits."),
        ("", "", "The key is missing. Your PIN has 6 to 64 digits."),
    ] {
        let form = store(&mut panel, key, pin).await;
        let problem = form.problem.clone().unwrap();
        assert_eq!(
            problem,
            format!("{said} Nothing was sent. Fill in every field again.")
        );
        assert!(asks_for_both(&form));
    }
    assert_eq!(hub.state().routes.len(), asked);

    let longest = "\"\\".repeat(4096);
    let done = store(&mut panel, &longest, PIN).await;
    assert!(words(&done).contains("The hub stored the key"));
    assert_eq!(hub.state().secrets, [longest]);
}

#[tokio::test]
async fn after_a_wrong_pin_the_key_is_neither_asked_for_nor_sent_again() {
    let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
    let form = store(&mut panel, VALUE, "135790").await;
    assert_eq!(form.problem.as_deref(), Some("That PIN isn't right."));
    assert_eq!(fields(&form), [FIELD]);
    assert!(words(&form).contains("The hub holds the key for this request."));
    assert_eq!(hub.state().effects.len(), 0);

    let done = pressed(&mut panel, press(CONFIRM, Some(PIN))).await;
    assert!(words(&done).contains("The hub stored the key"));
    let state = hub.state();
    assert_eq!((state.secrets.len(), state.effects.len()), (1, 1));
}

#[tokio::test]
async fn without_an_answer_the_key_is_not_sent_again_and_only_a_new_request_takes_one() {
    for (what, arrived) in [("lost", 1), ("never", 0), ("unavailable", 0), ("other", 1)] {
        let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
        match what {
            "lost" => hub.state().lost = Some(("operation-secret", true)),
            "never" => hub.state().lost = Some(("operation-secret", false)),
            "unavailable" => hub.state().refused = Some(("operation-secret", "UNAVAILABLE")),
            _ => {
                hub.state().edit = Some(Box::new(|route, answer| {
                    if route == "operation-secret" {
                        answer["id"] = json!(OWNER);
                    }
                }));
            }
        }
        let form = store(&mut panel, VALUE, PIN).await;
        assert!(words(&form).contains("It isn't known whether the hub got what was entered"));
        assert_eq!(actions(&form), [AGAIN, CLOSE], "{what}");
        store(&mut panel, VALUE, PIN).await;
        {
            let mut state = hub.state();
            let sent = state.routes.iter().filter(|at| **at == "operation-secret");
            assert_eq!((sent.count(), state.secrets.len()), (1, arrived), "{what}");
            assert!(!state.routes.contains(&"challenge") && state.effects.is_empty());
            (state.refused, state.edit) = (None, None);
        }

        let fresh = pressed(&mut panel, press(AGAIN, None)).await;
        assert!(asks_for_both(&fresh));
        store(&mut panel, VALUE, PIN).await;
        let state = hub.state();
        assert_eq!((state.secrets.len(), state.effects.len()), (arrived + 1, 1));
        assert_eq!(state.effects[0]["op"], "01JAZ3W3B6Q8M2V0G5T9K4X002");
    }
}

#[tokio::test]
async fn a_key_that_was_refused_or_never_sent_can_be_entered_again_for_the_same_request() {
    const REFUSED: &str = "The hub didn't take what was entered, and nothing was changed.";
    const UNSENT: &str = "The hub didn't answer. What you entered wasn't sent.";
    for (route, code, said) in [
        ("operation-secret", "INVALID_REQUEST", REFUSED),
        ("operation-secret", "TOO_LARGE", REFUSED),
        ("operation-secret", "HUB_UNREACHABLE", UNSENT),
        ("operation-review", "HUB_UNANSWERED", UNSENT),
    ] {
        let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
        hub.state().refused = Some((route, code));
        let form = store(&mut panel, VALUE, PIN).await;
        assert_eq!(
            form.problem.clone().unwrap(),
            format!("{said} Fill in every field again.")
        );
        assert!(asks_for_both(&form));
        hub.state().refused = None;
        store(&mut panel, VALUE, PIN).await;
        let state = hub.state();
        assert_eq!((state.secrets.len(), state.effects.len()), (1, 1));
    }
}

#[tokio::test]
async fn no_key_is_sent_for_a_request_that_ended_changed_or_lost_its_right() {
    for (what, said) in [
        ("ended", "This request ended after two minutes."),
        ("restart", "The hub no longer has this request."),
        ("revoked", "This device may not do this on this hub."),
        ("changed", "something else than what was asked for"),
    ] {
        let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
        match what {
            "ended" => hub.pass(Duration::from_secs(120)),
            "restart" => hub.restart(),
            "revoked" => hub.state().capabilities.clear(),
            _ => {
                hub.state().edit = Some(Box::new(|route, answer| {
                    if route == "operation-review" {
                        let ends = answer["expiresAt"].as_u64().unwrap();
                        answer["expiresAt"] = json!(ends + 1);
                    }
                }));
            }
        }
        let form = store(&mut panel, VALUE, PIN).await;
        assert!(words(&form).contains(said), "{what}: {}", words(&form));
        assert_eq!(actions(&form), [AGAIN, CLOSE]);
        assert!(!hub.state().routes.contains(&"operation-secret"), "{what}");
    }
}

#[tokio::test]
async fn a_request_that_ends_with_the_key_at_the_hub_starts_from_the_beginning() {
    let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
    store(&mut panel, VALUE, "135790").await;
    hub.pass(Duration::from_secs(120));
    let ended = pressed(&mut panel, press(CONFIRM, Some(PIN))).await;
    assert!(words(&ended).contains("Nothing was confirmed."));
    assert!(asks_for_both(
        &pressed(&mut panel, press(AGAIN, None)).await
    ));
    store(&mut panel, VALUE, PIN).await;
    let state = hub.state();
    assert_eq!((state.secrets.len(), state.effects.len()), (2, 1));
}

#[tokio::test]
async fn closing_while_the_key_is_on_its_way_confirms_nothing() {
    let (hub, panel) = opened(Kind::ToolSecretSet).await;
    let (go, late) = oneshot::channel();
    hub.state().late = Some(("operation-secret", late));
    let desk = Desk::default();
    let serial = desk.open(Box::new(panel));
    let press = || desk.press(serial, filled(&[(KEY, VALUE)], PIN), &Clock::system());
    let running = tokio::spawn(press().unwrap().run());
    while hub.state().late.is_some() && !running.is_finished() {
        tokio::task::yield_now().await;
    }
    assert_eq!(press().err(), Some("PANEL_BUSY"));
    assert_hidden(&dump(&desk));

    desk.close(serial).unwrap();
    assert_eq!(running.await.unwrap(), Err("PANEL_CLOSED"));
    assert!(go.send(()).is_err(), "nobody waits for the answer");
    assert!(desk.shown().is_none());
    assert_hidden(&dump(&desk));
    let state = hub.state();
    assert!(!state.routes.contains(&"challenge") && state.effects.is_empty());
}

#[tokio::test]
async fn an_uncertain_end_says_where_to_look() {
    let (hub, mut panel) = opened(Kind::ToolSecretSet).await;
    hub.state().lost = Some(("admin", true));
    let form = store(&mut panel, VALUE, PIN).await;
    assert!(words(&form).contains("It isn't certain whether the hub stored the key"));
    assert_eq!(actions(&form), [CLOSE]);
    store(&mut panel, VALUE, PIN).await;
    let state = hub.state();
    assert_eq!((state.secrets.len(), state.effects.len()), (1, 1));
}

/// The answers of a hub on the wire while one key is stored, with `answer` as the one to the key.
fn script(key: &HubKey, operation: &str, answer: Value) -> Value {
    let kind = Kind::ToolSecretSet;
    let hub: String = key.pin().iter().map(|byte| format!("{byte:02x}")).collect();
    let (digest, ends) = (jcs_sha256(&subject(kind)).unwrap(), START + 120_000);
    let text = |value: Value| json!({"text": value.to_string()});
    let review = text(json!({
        "id": operation, "kind": kind.name(), "digest": digest, "subject": subject(kind),
        "expiresAt": ends, "remainingMs": 120_000,
    }));
    let statement = json!({
        "v": 1, "hub": hub, "epoch": 3, "device": DEVICE, "nonce": "AAECAwQFBgcICQoLDA0ODw",
        "iat": START, "exp": ends, "op": operation, "kind": kind.name(), "digest": digest,
    });
    let statement = base64url_encode(jcs::canonicalize(&statement).unwrap().as_bytes());
    json!([
        text(json!({
            "deviceId": DEVICE, "epoch": 3, "confirmed": true, "testUpstreams": false,
            "capabilities": ["admin"],
        })),
        text(json!({"id": operation})),
        review,
        review,
        answer,
        review,
        text(json!({"id": operation, "kind": "admin.v1", "statement": statement})),
        text(json!({"id": operation, "kind": "admin.v1"})),
    ])
}

#[tokio::test]
async fn the_key_crosses_the_pinned_connection_once_answered_twice_or_never() {
    const OPERATION: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
    for (answer, requests, said) in [
        (
            twice(&json!({"id": OPERATION})),
            8,
            "The hub stored the key",
        ),
        (json!({"drop": true}), 5, "it isn't sent again"),
    ] {
        let (records, key) = (TestStore::new(), HubKey::new());
        let script = script(&key, OPERATION, answer);
        let (peer, _) = paired(&records, PROFILE, &key, script).await;
        let client = HubClient::new(trusted(&records, PROFILE).await);
        let asked = asked(Kind::ToolSecretSet);
        let (timer, differing) = (Timer::system(), Differing::default());
        let opened = AdminPanel::open(Arc::new(client), timer, differing, asked).await;
        let mut panel = opened.unwrap();
        for _ in 0..2 {
            let form = store(&mut panel, VALUE, PIN).await;
            assert!(words(&form).contains(said), "{}", words(&form));
        }

        let seen: Vec<Value> = (0..requests).map(|_| peer.event("request")).collect();
        let with_key: Vec<&Value> = seen
            .iter()
            .filter(|request| request.to_string().contains("DYTEST"))
            .collect();
        assert_eq!(with_key.len(), 1);
        assert_eq!(
            (&with_key[0]["path"], &with_key[0]["body"]),
            (
                &json!(format!("/device/v1/operations/{OPERATION}/secret")),
                &json!(format!(r#"{{"secret":"{VALUE}"}}"#))
            )
        );
        let ended = peer.stop();
        assert_eq!((ended.requests, ended.unexpected), (requests, 0));
    }
}

const NEW: &str = "135790";

async fn change(panel: &mut AdminPanel, current: &str, new: &str, again: &str) -> Form {
    let values = [(NEW_PIN, new), (NEW_PIN_AGAIN, again)];
    let form = pressed(panel, filled(&values, current)).await;
    let text = format!("{}{form:?}", words(&form));
    assert!(!text.contains(PIN) && !text.contains(NEW), "{text}");
    form
}

#[tokio::test]
async fn a_new_pin_counts_once_the_current_one_has_confirmed_it() {
    let (hub, mut panel) = opened(Kind::PinChange).await;
    let form = panel.form();
    assert_eq!(form.title, "Change your PIN");
    assert_eq!(fields(&form), [FIELD, NEW_PIN, NEW_PIN_AGAIN]);
    assert!(words(&form).contains(r#""label":"Current PIN""#));

    let done = change(&mut panel, PIN, NEW, NEW).await;
    assert!(words(&done).contains("The new PIN counts from now on."));
    assert_eq!(hub.state().secrets, [NEW]);
    assert_eq!(hub.state().effects.len(), 1);
    assert_eq!(hub.check_pin(&json!(PIN)), Err("PIN_INVALID"));
    assert_eq!(hub.check_pin(&json!(NEW)), Ok(()));
}

#[tokio::test]
async fn a_new_pin_has_the_hubs_form_is_the_same_twice_and_is_another_one() {
    let (hub, mut panel) = opened(Kind::PinChange).await;
    let asked = hub.state().routes.len();
    let long = "1".repeat(65);
    for (current, new, again, said) in [
        (PIN, "", "", "The new PIN needs 6 to 64 digits."),
        (PIN, "12345", "12345", "The new PIN needs 6 to 64 digits."),
        (PIN, &long, &long, "The new PIN needs 6 to 64 digits."),
        (
            PIN,
            "１２３４５６",
            "１２３４５６",
            "The new PIN needs 6 to 64 digits.",
        ),
        (PIN, NEW, "135791", "The new PIN isn't the same both times."),
        (PIN, PIN, PIN, "The new PIN is the one that you have now."),
        ("48291", NEW, NEW, "Your PIN has 6 to 64 digits."),
    ] {
        let form = change(&mut panel, current, new, again).await;
        let problem = form.problem.clone().unwrap();
        assert!(problem.starts_with(said), "{problem}");
        assert_eq!(fields(&form), [FIELD, NEW_PIN, NEW_PIN_AGAIN]);
    }
    assert_eq!(
        hub.state().routes.len(),
        asked,
        "nothing left this computer"
    );
}

#[tokio::test]
async fn a_wrong_current_pin_changes_nothing_and_too_many_lock_it() {
    let (hub, mut panel) = opened(Kind::PinChange).await;
    let form = change(&mut panel, "000000", NEW, NEW).await;
    assert_eq!(form.problem.as_deref(), Some("That PIN isn't right."));
    assert_eq!(fields(&form), [FIELD]);
    assert!(words(&form).contains("The hub holds the new PIN for this request."));
    for _ in 1..5 {
        pressed(&mut panel, press(CONFIRM, Some("000000"))).await;
    }
    let locked = pressed(&mut panel, press(CONFIRM, Some(PIN))).await;
    assert!(locked.problem.unwrap().contains("The PIN is locked"));
    let state = hub.state();
    assert_eq!((state.secrets.len(), state.effects.len()), (1, 0));
}

#[tokio::test]
async fn an_uncertain_change_says_which_pin_to_try_first() {
    let (hub, mut panel) = opened(Kind::PinChange).await;
    hub.state().lost = Some(("admin", true));
    let form = change(&mut panel, PIN, NEW, NEW).await;
    assert!(words(&form).contains("It isn't certain which PIN counts now. Try the new one"));
    assert_eq!(actions(&form), [CLOSE]);
}

#[tokio::test]
async fn an_operation_takes_one_secret_and_has_no_challenge_without_it() {
    let hub = FakeHub::new().await;
    let secret = Secret::take(&mut filled(&[(KEY, VALUE)], PIN), KEY);
    let backup = asked(Kind::DataBackup);
    let shown = propose(&hub, &backup).await.unwrap();
    assert_eq!(
        hand_over(&hub, &backup, &shown, &secret).await,
        Err(Halt::Over("OPERATION_KIND_REFUSED"))
    );
    assert!(hub.state().secrets.is_empty());

    let asked = asked(Kind::ToolSecretSet);
    let shown = propose(&hub, &asked).await.unwrap();
    let early = confirm(&hub, &asked, &shown, PIN).await;
    assert_eq!(early, Err(Halt::Over("STALE")));
    hand_over(&hub, &asked, &shown, &secret).await.unwrap();
    assert_eq!(
        hand_over(&hub, &asked, &shown, &secret).await,
        Err(Halt::Over("STALE"))
    );
    confirm(&hub, &asked, &shown, PIN).await.unwrap();
    assert_eq!(hub.state().effects.len(), 1);
}
