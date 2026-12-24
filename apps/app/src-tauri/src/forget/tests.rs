//! Synthetic hubs and stores only; every connection is a real pinned one on this machine.

use std::time::{Duration, Instant};

use draftyak_transport::{
    device_request::{DeviceRequest, DeviceStatus},
    key_store::{StoreError, testing::TestStore},
};
use serde_json::json;

use crate::{
    transport_adapter::{
        HubClient, HubError,
        tests::{DEVICE, PROFILE, hub::HubKey, opened, paired},
    },
    trust::{HubStanding, TrustError},
};

const OTHER: &str = "dytest-other";
const READY: &str = r#"{"cursor":"one","type":"ready"}"#;

#[tokio::test]
async fn forgetting_ends_every_use_and_deletes_only_this_profiles_secrets() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let window = json!({ "keep": true, "text": r#"{"pairingCode":"draftyak-pair:v1:synthetic"}"# });
    let script = json!([{ "frames": [READY] }, window]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let (other, _) = paired(&records, OTHER, &key, json!([])).await;
    let kept = records.record(OTHER).unwrap().unwrap();

    let client = HubClient::new(opened(&records, PROFILE).await);
    let mut events = client.events(None).await.unwrap();
    assert!(events.next().await.unwrap().is_some());
    let request = DeviceRequest::new(
        "pairing-window",
        None,
        Some(br#"{"pin":"123456","role":"device"}"#),
    )
    .unwrap();
    let mut window = client.request(&request).await.unwrap();
    let started = Instant::now();
    let (ended, (), forgotten) =
        tokio::join!(events.next(), window.closed(), client.trust().forget());
    forgotten.unwrap();
    assert!(started.elapsed() < Duration::from_secs(4));
    assert_eq!(ended.unwrap_err(), HubError::Trust(TrustError::Changed));
    for _ in 0..2 {
        hub.event("closed");
    }
    assert_eq!(client.trust().standing(), HubStanding::Unpaired);
    assert_eq!(
        client.request(&request).await.unwrap_err(),
        HubError::Trust(TrustError::NotPaired)
    );
    assert!(records.record(PROFILE).unwrap().is_none());
    assert_eq!(
        opened(&records, PROFILE).await.standing(),
        HubStanding::Unpaired
    );
    assert!(records.record(OTHER).unwrap().unwrap() == kept);
    assert!(matches!(
        opened(&records, OTHER).await.standing(),
        HubStanding::Paired(_)
    ));
    assert_eq!(hub.stop().accepted, 2);
    drop(other);

    let again = client.trust().begin_pairing(key.pin()).await;
    assert!(again.is_ok(), "a forgotten profile pairs again");
    client.trust().forget().await.unwrap();
    assert!(records.record(PROFILE).unwrap().is_none());
}

#[tokio::test]
async fn a_failed_deletion_admits_nothing_until_forgetting_is_finished() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let trust = client.trust();
    for fail in [
        TestStore::fail_writes,
        TestStore::ignore_removes,
        TestStore::fail_reads,
    ] {
        fail(&records, true).unwrap();
        assert!(matches!(
            trust.forget().await,
            Err(TrustError::Store(
                StoreError::WriteFailed | StoreError::Unavailable
            ))
        ));
        fail(&records, false).unwrap();
        assert_eq!(
            trust.standing(),
            HubStanding::Unavailable(TrustError::Forgetting)
        );
        for refusal in [
            client.status().await.unwrap_err(),
            HubError::Trust(trust.reload().await.unwrap_err()),
            HubError::Trust(trust.begin_pairing(key.pin()).await.unwrap_err()),
            HubError::Trust(
                trust
                    .accept_rotation(key.rotation(3, &HubKey::new()))
                    .await
                    .unwrap_err(),
            ),
        ] {
            assert_eq!(refusal, HubError::Trust(TrustError::Forgetting));
            assert_eq!(refusal.code(), "HUB_FORGET_UNFINISHED");
        }
    }
    trust.forget().await.unwrap();
    assert!(records.record(PROFILE).unwrap().is_none());
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn a_deletion_that_breaks_off_never_returns_to_the_hub() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let trust = opened(&records, PROFILE).await;
    let turn = trust.turn().await;
    trust.fence(&turn).await;
    assert_eq!(
        trust
            .finish::<()>(turn, |_| panic!("synthetic break"))
            .await,
        Err(TrustError::Store(StoreError::Unavailable))
    );
    assert!(records.record(PROFILE).unwrap().is_some());
    assert_eq!(trust.reload().await, Err(TrustError::Forgetting));
    assert_eq!(trust.admit().err(), Some(TrustError::Forgetting));
    trust.forget().await.unwrap();
    assert!(records.record(PROFILE).unwrap().is_none());
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn forgetting_waits_for_running_uses_and_reports_one_that_does_not_end() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let trust = opened(&records, PROFILE).await;
    let stuck = trust.admit().unwrap();
    let started = Instant::now();
    assert_eq!(trust.forget().await, Err(TrustError::Forgetting));
    assert!(started.elapsed() >= Duration::from_secs(5));
    assert!(records.record(PROFILE).unwrap().is_some());
    assert_eq!(trust.admit().err(), Some(TrustError::Forgetting));

    let (forgotten, ()) = tokio::join!(trust.forget(), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(records.record(PROFILE).unwrap().is_some());
        drop(stuck);
    });
    forgotten.unwrap();
    assert!(records.record(PROFILE).unwrap().is_none());
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn a_record_that_cannot_be_read_can_still_be_forgotten() {
    let records = TestStore::new();
    records.replace_record(PROFILE, b"not a record").unwrap();
    let trust = opened(&records, PROFILE).await;
    assert_eq!(
        trust.standing(),
        HubStanding::Unavailable(TrustError::Store(StoreError::Corrupt))
    );
    trust.forget().await.unwrap();
    assert!(records.record(PROFILE).unwrap().is_none());
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    trust.forget().await.unwrap();
}

#[tokio::test]
async fn a_report_that_arrives_while_forgetting_neither_delays_it_nor_restores_the_hub() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let trust = opened(&records, PROFILE).await;
    let later = DeviceStatus {
        device_id: DEVICE.to_owned(),
        epoch: 9,
        confirmed: false,
        capabilities: Vec::new(),
        test_upstreams: false,
    };
    let admission = trust.admit().unwrap();
    let started = Instant::now();
    let (forgotten, observed) = tokio::join!(trust.forget(), trust.observe(admission, &later));
    forgotten.unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "the two waited for each other"
    );
    assert_eq!(observed, Err(TrustError::NotPaired));
    assert!(records.record(PROFILE).unwrap().is_none());
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert_eq!(hub.stop().accepted, 0);
}
