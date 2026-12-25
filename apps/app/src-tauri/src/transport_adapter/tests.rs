//! Synthetic hubs and stores only; every connection is a real pinned one on this machine.

#[path = "../../../../../crates/draftyak-transport/tests/support/device-hub-peer.rs"]
pub(crate) mod hub;

use std::{net::TcpListener, time::Duration};

use draftyak_transport::{
    device_events::DeviceEvent,
    device_request::{DeviceRequest, ExchangeError},
    key_store::{HubPairing, StoreError, testing::TestStore},
};
use hub::{Hub, HubKey};
use serde_json::{Value, json};
use tokio::time::{Instant, timeout};

use super::{EXCHANGES, HubClient, HubError, PAIRING_WINDOW};
use crate::{
    device_store::DeviceStore,
    trust::{DeviceReport, HubStanding, HubTrust, TrustError},
};

pub(crate) const PROFILE: &str = "dytest-client";
pub(crate) const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const READY: &str = r#"{"cursor":"one","type":"ready"}"#;

pub(crate) async fn opened(records: &TestStore, profile: &str) -> HubTrust {
    HubTrust::open(DeviceStore::from(records.open(profile).unwrap())).await
}
/// Pairs `profile` with `key` at epoch 3 and starts that hub for the profile's own certificate.
pub(crate) async fn paired(
    records: &TestStore,
    profile: &str,
    key: &HubKey,
    script: Value,
) -> (Hub, [u8; 32]) {
    let trust = opened(records, profile).await;
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let certificate = attempted.transport_spki_hash();
    let hub = key.serve(certificate, script);
    let pairing = HubPairing::new(DEVICE, 3, std::slice::from_ref(&hub.address)).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();
    (hub, certificate)
}
pub(crate) fn status(device: &str, epoch: u64) -> Value {
    let body = format!(
        r#"{{"capabilities":["read","approve"],"confirmed":true,"deviceId":"{device}","epoch":{epoch},"testUpstreams":false}}"#
    );
    json!({ "text": body })
}
fn pause() -> DeviceRequest {
    DeviceRequest::new("sync-pause", None, Some(br#"{"paused":true}"#)).unwrap()
}
fn closed_port() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().to_string()
}

#[tokio::test]
async fn a_restarted_profile_reaches_its_hub_and_keeps_the_epoch_it_learned() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let script = json!([
        status(DEVICE, 3),
        status(DEVICE, 5),
        status(DEVICE, 4),
        status("01JAZ3W3B6Q8M2V0G5T9K4X7RJ", 5),
        { "text": r#"{"paused":true}"# },
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;

    let client = HubClient::new(opened(&records, PROFILE).await);
    assert_eq!(client.status().await.unwrap().epoch, 3);
    let learned = client.status().await.unwrap();
    assert_eq!((learned.epoch, learned.confirmed), (5, true));

    let client = HubClient::new(opened(&records, PROFILE).await);
    assert_eq!(client.trust().admit().unwrap().hub().pairing().epoch(), 5);
    assert_eq!(
        client.status().await.unwrap_err(),
        HubError::Trust(TrustError::EarlierEpoch)
    );
    assert_eq!(
        client.status().await.unwrap_err(),
        HubError::Trust(TrustError::OtherDevice)
    );
    assert_eq!(client.trust().admit().unwrap().hub().pairing().epoch(), 5);
    let answer = client.request(&pause()).await.unwrap();
    assert_eq!(answer.body(), br#"{"paused":true}"#);
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (5, 0));
}

#[tokio::test]
async fn the_trust_keeps_what_its_hub_last_said_about_this_device() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let script = json!([
        status(DEVICE, 3),
        status("01JAZ3W3B6Q8M2V0G5T9K4X7RJ", 3),
        status(DEVICE, 3),
        { "drop": true },
        status(DEVICE, 2),
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let trust = client.trust().clone();
    let mut changes = trust.changes();
    assert_eq!(trust.device(), None);
    for expected in [
        DeviceReport::Confirmed,
        DeviceReport::Changed,
        DeviceReport::Confirmed,
        DeviceReport::Confirmed,
        DeviceReport::Changed,
    ] {
        let known = trust.device() == Some(expected);
        let _ = client.status().await;
        assert_eq!(trust.device(), Some(expected));
        assert_eq!(changes.has_changed().unwrap(), !known);
        changes.borrow_and_update();
    }
    assert_eq!(hub.stop().unexpected, 0);

    let at = trust.admit().unwrap().at();
    trust.forget().await.unwrap();
    assert_eq!(trust.device(), None);
    trust.learn(at, DeviceReport::Confirmed);
    assert_eq!(trust.device(), None, "that hub is forgotten");
}

#[tokio::test]
async fn a_working_address_is_found_and_tried_first_from_then_on() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let trust = opened(&records, PROFILE).await;
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let certificate = attempted.transport_spki_hash();
    let stranger = HubKey::new().serve(certificate, json!([]));
    let hub = key.serve(certificate, json!([status(DEVICE, 3), status(DEVICE, 3)]));
    let addresses = [closed_port(), stranger.address.clone(), hub.address.clone()];
    let pairing = HubPairing::new(DEVICE, 3, &addresses).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();

    let client = HubClient::new(trust);
    client.status().await.unwrap();
    assert_eq!(
        client.addresses(client.trust().admit().unwrap().hub()),
        [&addresses[2], &addresses[0], &addresses[1]].map(String::as_str)
    );
    client.status().await.unwrap();
    assert_eq!(hub.stop().accepted, 2);
    let trust = client.trust();
    let error = client.status().await.unwrap_err();
    assert_eq!(error, HubError::Stranger);
    assert_eq!(error.code(), "HUB_IDENTITY_MISMATCH");
    assert!(!error.may_have_applied());
    assert_eq!(trust.device(), Some(DeviceReport::Confirmed));

    // Nothing says where this one's hub was last.
    let restarted = HubClient::new(trust.clone());
    let error = restarted.status().await.unwrap_err();
    assert_eq!(error, HubError::WrongHub);
    assert_eq!(error.code(), "HUB_IDENTITY_MISMATCH");
    assert!(!error.may_have_applied());
    assert_eq!(trust.device(), Some(DeviceReport::Changed));
    assert_eq!(stranger.stop().requests, 0);
    let error = client.status().await.unwrap_err();
    assert_eq!(error, HubError::Unreachable);
    assert_eq!(error.code(), "HUB_UNREACHABLE");
}

#[tokio::test]
async fn a_local_hub_is_reached_only_at_its_current_loopback_address() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let trust = opened(&records, PROFILE).await;
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let certificate = attempted.transport_spki_hash();
    let pairing = HubPairing::new(DEVICE, 3, &[]).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();
    let client = HubClient::new(trust);
    let error = client.status().await.unwrap_err();
    assert_eq!(error, HubError::NoAddress);
    assert_eq!(error.code(), "HUB_ADDRESS_UNKNOWN");

    for _ in 0..2 {
        let hub = key.serve(certificate, json!([status(DEVICE, 3)]));
        client
            .set_local_address(Some(hub.address.parse().unwrap()))
            .unwrap();
        client.status().await.unwrap();
        assert_eq!(hub.stop().accepted, 1);
    }
    let hub = key.serve(certificate, json!([status(DEVICE, 3)]));
    client
        .set_local_address(Some(hub.address.parse().unwrap()))
        .unwrap();
    assert_eq!(
        client.set_local_address(Some("192.0.2.10:7443".parse().unwrap())),
        Err(HubError::NoAddress)
    );
    assert_eq!(client.status().await.unwrap_err(), HubError::NoAddress);
    client.set_local_address(None).unwrap();
    assert_eq!(client.status().await.unwrap_err(), HubError::NoAddress);
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn a_lost_answer_says_the_request_may_have_applied_and_is_not_sent_again() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let refused = |status: u16, code: &str| {
        let body = format!(r#"{{"code":"{code}"}}"#);
        json!({ "status": status, "text": body })
    };
    let script = json!([
        { "drop": true },
        { "text": "{}" },
        refused(503, "UNAVAILABLE"),
        refused(403, "FORBIDDEN"),
        refused(503, "SCHEDULING_UNAVAILABLE"),
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let mut doubts = client.trust().doubts();
    for (expected, code, applied) in [
        (ExchangeError::Unanswered, "HUB_UNANSWERED", true),
        (ExchangeError::InvalidAnswer, "HUB_ANSWER_INVALID", true),
    ] {
        let error = client.request(&pause()).await.unwrap_err();
        assert_eq!(error, HubError::Exchange(expected));
        assert_eq!((error.code(), error.may_have_applied()), (code, applied));
        assert!(!doubts.has_changed().unwrap());
    }
    for (code, applied) in [
        ("UNAVAILABLE", true),
        ("FORBIDDEN", false),
        ("SCHEDULING_UNAVAILABLE", false),
    ] {
        let error = client.request(&pause()).await.unwrap_err();
        assert_eq!((error.code(), error.may_have_applied()), (code, applied));
        assert_eq!(doubts.has_changed().unwrap(), code == "FORBIDDEN");
        doubts.mark_unchanged();
    }
    assert!(HubError::Exchange(ExchangeError::TimedOut).may_have_applied());
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (5, 0));
}

#[tokio::test]
async fn a_burst_of_requests_is_limited_and_all_of_it_ends_with_the_trust() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let script = vec![json!({ "silent": true }); EXCHANGES];
    let (hub, _) = paired(&records, PROFILE, &key, json!(script)).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let burst: Vec<_> = (0..EXCHANGES + 4)
        .map(|_| {
            let client = client.clone();
            tokio::spawn(async move { client.request(&pause()).await.map(drop) })
        })
        .collect();
    let hub = tokio::task::spawn_blocking(move || {
        for _ in 0..EXCHANGES {
            hub.event("request");
        }
        hub
    })
    .await
    .unwrap();
    let trust = client.trust().clone();
    tokio::spawn(async move { trust.forget().await })
        .await
        .unwrap()
        .unwrap();
    for request in burst {
        let error = request.await.unwrap().unwrap_err();
        assert_eq!(error, HubError::Trust(TrustError::Changed));
        // Eight of them had reached the hub, and nothing tells which.
        assert!(error.may_have_applied());
    }
    let seen = hub.stop();
    assert_eq!((seen.accepted, seen.unexpected), (8, 0));
}

#[tokio::test]
async fn a_new_hub_key_ends_the_open_stream_and_moves_every_later_connection() {
    let (records, first, second) = (TestStore::new(), HubKey::new(), HubKey::new());
    let (old_hub, certificate) =
        paired(&records, PROFILE, &first, json!([{ "frames": [READY] }])).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let mut events = client.events(Some("zero")).await.unwrap();
    assert_eq!(old_hub.event("stream")["request"], r#"{"after":"zero"}"#);
    assert!(matches!(
        events.next().await.unwrap(),
        Some(DeviceEvent::Ready { .. })
    ));

    let reading = tokio::spawn(async move {
        let ended = events.next().await;
        (ended, events.next().await)
    });
    client
        .trust()
        .accept_rotation(first.rotation(3, &second))
        .await
        .unwrap();
    let (ended, after) = reading.await.unwrap();
    assert_eq!(ended.unwrap_err(), HubError::Trust(TrustError::Changed));
    assert!(after.unwrap().is_none());
    old_hub.event("closed");
    assert_eq!(client.status().await.unwrap_err(), HubError::WrongHub);

    let new_hub = second.serve(certificate, json!([status(DEVICE, 3), status(DEVICE, 3)]));
    client
        .set_local_address(Some(new_hub.address.parse().unwrap()))
        .unwrap();
    client.status().await.unwrap();
    let restarted = HubClient::new(opened(&records, PROFILE).await);
    restarted
        .set_local_address(Some(new_hub.address.parse().unwrap()))
        .unwrap();
    restarted.status().await.unwrap();
    assert_eq!(new_hub.stop().accepted, 2);
    assert_eq!(old_hub.stop().accepted, 1);
}

fn pairing_window() -> DeviceRequest {
    let body = br#"{"pin":"123456","role":"device"}"#;
    DeviceRequest::new("pairing-window", None, Some(body)).unwrap()
}
/// A window that the hub leaves open, on a connection that carries nothing more.
fn window() -> Value {
    json!({ "keep": true, "text": r#"{"pairingCode":"draftyak-pair:v1:synthetic"}"# })
}

#[tokio::test]
async fn a_pairing_window_ends_in_time_when_nothing_more_arrives() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([window()])).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let asked = Instant::now();
    let mut answer = client.request(&pairing_window()).await.unwrap();
    let until = answer.window.as_ref().unwrap().until;
    assert!((asked + PAIRING_WINDOW..=Instant::now() + PAIRING_WINDOW).contains(&until));
    let waited = timeout(Duration::from_millis(50), answer.closed()).await;
    assert!(waited.is_err(), "the window ended before its time");

    answer.window.as_mut().unwrap().until = Instant::now();
    timeout(Duration::from_secs(5), answer.closed())
        .await
        .expect("the window ends by itself");
    hub.event("closed");
}

#[tokio::test]
async fn an_opened_pairing_window_ends_with_the_trust_it_was_opened_under() {
    let (records, first, second) = (TestStore::new(), HubKey::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &first, json!([window()])).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let mut answer = client.request(&pairing_window()).await.unwrap();
    assert!(answer.body().starts_with(br#"{"pairingCode":"#));
    let ((), accepted) = tokio::join!(
        answer.closed(),
        client.trust().accept_rotation(first.rotation(3, &second))
    );
    accepted.unwrap();
    hub.event("closed");
    answer.closed().await;
}

#[tokio::test]
async fn two_profiles_reach_only_their_own_hubs() {
    let (records, first, second) = (TestStore::new(), HubKey::new(), HubKey::new());
    let (left, _) = paired(&records, "dytest-left", &first, json!([status(DEVICE, 3)])).await;
    let (right, _) = paired(
        &records,
        "dytest-right",
        &second,
        json!([status(DEVICE, 3)]),
    )
    .await;
    let clients = [
        HubClient::new(opened(&records, "dytest-left").await),
        HubClient::new(opened(&records, "dytest-right").await),
    ];
    assert_ne!(clients[0].trust().standing(), clients[1].trust().standing());
    let crossed = opened(&records, "dytest-left").await;
    let crossed = HubClient::new(crossed);
    crossed
        .set_local_address(Some(right.address.parse().unwrap()))
        .unwrap();
    assert_eq!(crossed.status().await.unwrap_err(), HubError::WrongHub);
    for client in &clients {
        client.status().await.unwrap();
    }
    for hub in [left, right] {
        let seen = hub.stop();
        assert_eq!((seen.accepted, seen.rejected), (1, 0));
    }
}

#[tokio::test]
async fn an_unreadable_store_stops_every_use_and_never_looks_unpaired() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([status(DEVICE, 3)])).await;
    records.fail_reads(true).unwrap();
    let client = HubClient::new(opened(&records, PROFILE).await);
    let unavailable = TrustError::Store(StoreError::Unavailable);
    assert_eq!(
        client.trust().standing(),
        HubStanding::Unavailable(unavailable)
    );
    assert_eq!(
        client.status().await.unwrap_err(),
        HubError::Trust(unavailable)
    );
    assert_eq!(
        client.status().await.unwrap_err().code(),
        "STORE_UNAVAILABLE"
    );
    assert!(client.events(None).await.is_err());
    assert_eq!(client.trust().reload().await, Err(unavailable));

    records.fail_reads(false).unwrap();
    client.trust().reload().await.unwrap();
    client.status().await.unwrap();
    assert_eq!(hub.stop().accepted, 1);
}
