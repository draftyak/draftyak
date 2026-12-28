//! The real paired connection, signature and key store against a synthetic hub on this machine.

use std::sync::Arc;

use draftyak_protocol::{
    jcs::canonicalize,
    sign::{base64url_decode, base64url_encode},
    statements::{Statement, open_typed_statement},
};
use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};

use super::*;
use crate::{
    approval::{
        panel::{Panel, Press},
        send::{SendPanel, fetch},
        snapshot::{
            Refusal,
            tests::{Answers, EXPIRES_AT, OUTBOX, RUN, email, scheduling},
        },
        time::Clock,
    },
    transport_adapter::tests::{DEVICE, PROFILE, hub::HubKey, opened, paired},
};

const NOW: u64 = EXPIRES_AT - 60 * 60_000;

fn step(value: &Value) -> Value {
    json!({"text": value.to_string()})
}

fn status(epoch: u64) -> Value {
    step(&json!({
        "deviceId": DEVICE, "epoch": epoch, "confirmed": true,
        "capabilities": ["read", "approve"], "testUpstreams": false
    }))
}

fn review(key: &HubKey, epoch: u64) -> Value {
    let mut snapshot = email();
    snapshot["hub"] = json!(hex(&key.pin()));
    snapshot["epoch"] = json!(epoch);
    Answers::new(&snapshot, &json!([])).review
}

/// The four answers of one reading.
fn reading(review: &Value) -> [Value; 4] {
    [
        status(3),
        status(3),
        step(review),
        step(&scheduling("sidecar", "running", false)),
    ]
}

fn approval() -> Press {
    Press {
        action: "approve".into(),
        typed: [("pin".to_owned(), Zeroizing::new("493817".to_owned()))].into(),
        checks: [].into(),
    }
}

fn look() -> Press {
    Press {
        action: "look".into(),
        ..Press::default()
    }
}

#[tokio::test]
async fn an_approval_carries_this_devices_signature_over_the_hubs_own_statement() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let review = review(&key, 3);
    let statement = canonicalize(&json!({
        "v": 1, "hub": hex(&key.pin()), "epoch": 3, "device": DEVICE,
        "nonce": "AAECAwQFBgcICQoLDA0ODw", "iat": NOW, "exp": NOW + 120_000, "outbox": OUTBOX,
        "contentHash": review["contentHash"], "flagsHash": review["flagsHash"],
        "flagsAcked": [], "notBefore": null, "deliverBy": NOW + 900_000
    }))
    .unwrap();
    let mut approved = review.clone();
    approved["state"] = json!("APPROVED");
    let script: Vec<Value> = reading(&review)
        .into_iter()
        .chain([
            status(3),
            step(&json!({
                "kind": "approval.send.v1", "id": OUTBOX,
                "statement": base64url_encode(statement.as_bytes())
            })),
            step(&json!({"kind": "approval.send.v1", "id": OUTBOX})),
        ])
        .chain(reading(&approved))
        .collect();
    let (hub, _) = paired(&records, PROFILE, &key, json!(script)).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let read = fetch(&client, OUTBOX).await;
    let now = Arc::new(|| Clock::new(NOW, None));
    let mut panel = SendPanel::new(Arc::new(client.clone()), OUTBOX.into(), read, now);
    assert_eq!(panel.refusal(), None);
    panel.press(approval()).await;
    let form = panel.form();
    assert_eq!((form.title, form.problem), ("Approved", None));

    let requests: Vec<Value> = (0..11).map(|_| hub.event("request")).collect();
    assert_eq!(requests[5]["path"], "/device/v1/challenges");
    assert_eq!(requests[6]["path"], "/device/v1/approval/send");
    let envelope: Value = serde_json::from_str(requests[6]["body"].as_str().unwrap()).unwrap();
    assert_eq!(envelope["pin"], "493817");
    let bytes = |member: &str| base64url_decode(envelope[member].as_str().unwrap()).unwrap();
    assert_eq!(bytes("statement"), statement.as_bytes());
    let admission = client.trust().admit().unwrap();
    let opened = open_typed_statement(
        "approval.send.v1",
        &bytes("statement"),
        &bytes("signature"),
        &admission.hub().identity().signing_public_key(),
    );
    assert!(matches!(opened, Some(Statement::Send(_))));
    drop(admission);
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (11, 0));
}

#[tokio::test]
async fn a_later_epoch_is_taken_in_before_the_item_is_checked() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let later = review(&key, 5);
    let script = json!([
        status(5),
        status(5),
        step(&later),
        step(&scheduling("sidecar", "running", false)),
        status(5),
        status(5),
        step(&review(&key, 3)),
        step(&scheduling("sidecar", "running", false)),
        status(4),
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    assert!(fetch(&client, OUTBOX).await.is_ok());
    assert_eq!(client.trust().admit().unwrap().hub().pairing().epoch(), 5);
    assert_eq!(
        fetch(&client, OUTBOX).await.err(),
        Some(Refusal::HubMismatch)
    );
    assert_eq!(
        fetch(&client, OUTBOX).await.err(),
        Some(Refusal::HubMismatch)
    );
    assert_eq!(hub.stop().requests, 9);
}

#[tokio::test]
async fn an_answer_that_is_not_the_item_itself_is_refused_and_takes_an_open_one_away() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let whole = review(&key, 3);
    let spoiled = |spoil: fn(&mut Value)| {
        let mut review = whole.clone();
        spoil(&mut review);
        review
    };
    let answers = [
        spoiled(|review| review["contentHash"] = json!("b".repeat(64))),
        spoiled(|review| review["flagsHash"] = json!("b".repeat(64))),
        spoiled(|review| review["snapshot"]["body"]["text"] = json!("Another text\n")),
        spoiled(|review| review["id"] = json!(RUN)),
        spoiled(|review| {
            let mut snapshot = review["snapshot"].clone();
            snapshot["outbox"] = json!(RUN);
            *review = Answers::new(&snapshot, &json!([])).review;
            review["id"] = json!(RUN);
        }),
    ];
    // One byte more than the contract allows, and otherwise the item itself.
    let mut long = whole.to_string();
    long.extend(std::iter::repeat_n(' ', 1_048_577 - long.len()));
    let mut script = reading(&whole).to_vec();
    script.extend(
        answers
            .iter()
            .map(step)
            .chain([json!({"text": long})])
            .flat_map(|answer| [status(3), status(3), answer]),
    );
    let (hub, _) = paired(&records, PROFILE, &key, json!(script)).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let read = fetch(&client, OUTBOX).await;
    let now = Arc::new(|| Clock::new(NOW, None));
    let mut panel = SendPanel::new(Arc::new(client.clone()), OUTBOX.into(), read, now);
    assert_eq!(panel.form().title, "Review new email");
    // The hub no longer answers with what is on show, so that can't be approved any more.
    panel.press(look()).await;
    assert_eq!(panel.refusal(), Some(Refusal::Invalid));
    assert!(panel.form().review().is_none());
    for index in 1..=answers.len() {
        let read = fetch(&client, OUTBOX).await;
        assert_eq!(read.err(), Some(Refusal::Invalid), "{index}");
    }
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (22, 0));
}

#[tokio::test]
async fn a_failure_keeps_its_code_and_whether_it_may_have_applied() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let refused = |status: u16, code: &str| json!({"status": status, "text": json!({"code": code}).to_string()});
    let script = json!([
        refused(403, "PIN_INVALID"),
        refused(429, "PIN_LOCKED"),
        refused(503, "UNAVAILABLE"),
        {"drop": true}
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let request = json!({"kind": "approval.send.v1", "id": OUTBOX, "flagsAcked": []});
    for (code, may_have_applied) in [
        ("PIN_INVALID", false),
        ("PIN_LOCKED", false),
        ("UNAVAILABLE", true),
        ("HUB_UNANSWERED", true),
    ] {
        let body = Zeroizing::new(request.to_string().into_bytes());
        let failure = client.ask("challenge", None, Some(body)).await.unwrap_err();
        let expected = Failure {
            code,
            may_have_applied,
        };
        assert_eq!(failure, expected);
    }
    // What is outside the contract never leaves this computer.
    let failure = client.ask("send-review", Some("../status"), None).await;
    assert_eq!(failure.unwrap_err().code, "HUB_REQUEST_INVALID");
    assert_eq!(hub.stop().requests, 4);
}

#[tokio::test]
async fn only_events_about_the_item_count_and_a_lost_stream_is_opened_again() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let ready = json!({"cursor": "one", "type": "ready"}).to_string();
    let event = |kind: &str, id: &str| {
        json!({"cursor": "two", "ids": [id], "kind": kind, "type": "event"}).to_string()
    };
    let script = json!([
        {"frames": [
            ready, event("outbox.changed", RUN), event("draft.changed", OUTBOX),
            event("outbox.changed", OUTBOX)
        ], "then": "close"},
        {"status": 503},
        {"then": "drop"},
        {"frames": [ready]}
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let mut following = Following {
        client,
        outbox: OUTBOX.into(),
        events: None,
        heard: false,
        again: false,
        retry: Duration::from_millis(5),
    };
    // Heard at last, the event about the item, the end of the stream, and heard again.
    for heard in [true, true, false, true] {
        tokio::time::timeout(Duration::from_secs(20), following.next())
            .await
            .unwrap();
        assert_eq!(following.events.is_some(), heard);
    }
    drop(following);
    assert_eq!(hub.stop().accepted, 4);
}
