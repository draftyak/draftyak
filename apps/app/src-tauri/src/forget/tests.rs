//! Synthetic hubs and stores only; every connection is a real pinned one on this machine.

use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};

use draftyak_transport::{
    device_request::{DeviceRequest, DeviceStatus},
    key_store::{HubPairing, StoreError, testing::TestStore},
};
use serde_json::json;

use super::ForgetSubject;
use crate::{
    autostart::tests::Folder,
    device_store::DeviceStore,
    transport_adapter::{
        HubClient, HubError,
        tests::{DEVICE, PROFILE, hub::HubKey, opened, paired},
    },
    trust::{HubStanding, HubTrust, TrustError},
};

const OTHER: &str = "dytest-other";
const READY: &str = r#"{"cursor":"one","type":"ready"}"#;
const MARK: &str = "hub-forget-unfinished";

type Fault = fn(&TestStore, bool) -> Result<(), StoreError>;

const NOTHING_ELSE: fn() -> Result<(), &'static str> = || Ok(());

/// As [`opened`], for a profile whose `folder` remembers that forgetting has begun.
async fn marking(records: &TestStore, profile: &str, folder: &Path) -> HubTrust {
    let store = DeviceStore::from(records.open(profile).unwrap());
    HubTrust::open(store.marking_in(folder)).await
}

fn own(folders: &Folder, name: &str) -> std::path::PathBuf {
    let folder = folders.join(name);
    fs::create_dir(&folder).unwrap();
    folder
}

fn is_empty(folder: &Path) -> bool {
    fs::read_dir(folder).unwrap().next().is_none()
}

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

#[tokio::test]
async fn a_restart_after_a_failed_step_finds_a_locked_profile() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let (other, _) = paired(&records, OTHER, &key, json!([])).await;
    let kept = records.record(OTHER).unwrap().unwrap();
    let (folder, others) = (own(&folders, "first"), own(&folders, "second"));
    let faults: [(Fault, StoreError); 3] = [
        (TestStore::fail_writes, StoreError::WriteFailed),
        (TestStore::ignore_removes, StoreError::WriteFailed),
        (TestStore::fail_reads, StoreError::Unavailable),
    ];
    for (fail, error) in faults {
        let trust = marking(&records, PROFILE, &folder).await;
        assert!(records.record(PROFILE).unwrap().is_some());
        let shown = trust.forget_subject().unwrap();
        fail(&records, true).unwrap();
        assert_eq!(
            trust.forget_shown(shown, NOTHING_ELSE).await,
            Err(TrustError::Store(error))
        );
        fail(&records, false).unwrap();

        let trust = marking(&records, PROFILE, &folder).await;
        assert_eq!(
            trust.standing(),
            HubStanding::Unavailable(TrustError::Forgetting)
        );
        assert_eq!(trust.forget_subject(), Some(ForgetSubject::Unfinished));
        assert_eq!(trust.admit().err(), Some(TrustError::Forgetting));
        assert_eq!(trust.reload().await, Err(TrustError::Forgetting));
        assert_eq!(
            trust.begin_pairing(key.pin()).await.err(),
            Some(TrustError::Forgetting)
        );
    }
    let trust = marking(&records, PROFILE, &folder).await;
    trust
        .forget_shown(ForgetSubject::Unfinished, NOTHING_ELSE)
        .await
        .unwrap();
    assert!(records.record(PROFILE).unwrap().is_none() && is_empty(&folder));
    let trust = marking(&records, PROFILE, &folder).await;
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert!(trust.begin_pairing(key.pin()).await.is_ok());

    let trust = marking(&records, OTHER, &others).await;
    assert!(matches!(trust.standing(), HubStanding::Paired(_)));
    assert!(records.record(OTHER).unwrap().unwrap() == kept && is_empty(&others));
    assert_eq!(hub.stop().accepted + other.stop().accepted, 0);
}

#[tokio::test]
async fn an_end_of_the_app_between_two_steps_locks_the_profile() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let folder = own(&folders, "own");
    for deleted in [false, true] {
        if deleted {
            records.remove_record(PROFILE).unwrap();
        }
        fs::write(folder.join(MARK), "").unwrap();
        let trust = marking(&records, PROFILE, &folder).await;
        assert_eq!(trust.forget_subject(), Some(ForgetSubject::Unfinished));
        assert_eq!(trust.admit().err(), Some(TrustError::Forgetting));
    }
    let trust = marking(&records, PROFILE, &folder).await;
    trust.forget().await.unwrap();
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert!(is_empty(&folder));
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn a_mark_that_cannot_be_removed_keeps_the_profile_locked() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let folder = own(&folders, "own");
    fs::create_dir(folder.join(MARK)).unwrap();
    let trust = marking(&records, PROFILE, &folder).await;
    for _ in 0..2 {
        assert_eq!(trust.forget().await, Err(TrustError::Forgetting));
        assert!(records.record(PROFILE).unwrap().is_none());
        assert_eq!(trust.forget_subject(), Some(ForgetSubject::Unfinished));
    }
    let trust = marking(&records, PROFILE, &folder).await;
    assert_eq!(trust.forget_subject(), Some(ForgetSubject::Unfinished));
    fs::remove_dir(folder.join(MARK)).unwrap();
    trust
        .forget_shown(ForgetSubject::Unfinished, NOTHING_ELSE)
        .await
        .unwrap();
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn a_hub_is_not_forgotten_where_a_restart_would_not_know() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let kept = records.record(PROFILE).unwrap().unwrap();
    let missing = marking(&records, PROFILE, &folders.join("missing")).await;
    for trust in [opened(&records, PROFILE).await, missing.clone()] {
        let shown = trust.forget_subject().unwrap();
        let refused = trust.forget_shown(shown, NOTHING_ELSE).await.unwrap_err();
        assert_eq!(refused, TrustError::NotRecorded);
        assert_eq!(refused.code(), "HUB_FORGET_NOT_RECORDED");
        assert!(trust.admit().is_ok());
    }
    assert_eq!(missing.forget().await, Err(TrustError::NotRecorded));
    assert!(records.record(PROFILE).unwrap().unwrap() == kept);
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn a_decision_about_an_earlier_pairing_ends_nothing() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let folder = own(&folders, "own");
    let trust = marking(&records, PROFILE, &folder).await;
    let shown = trust.forget_subject().unwrap();
    trust
        .forget_shown(shown.clone(), NOTHING_ELSE)
        .await
        .unwrap();
    assert_eq!(trust.forget_subject(), None);
    assert_eq!(
        trust.forget_shown(shown.clone(), NOTHING_ELSE).await,
        Err(TrustError::Changed)
    );

    // The same hub, paired anew.
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let pairing = HubPairing::new(DEVICE, 3, &[]).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();
    let kept = records.record(PROFILE).unwrap().unwrap();
    for late in [shown, ForgetSubject::Unfinished] {
        assert_eq!(
            trust.forget_shown(late, NOTHING_ELSE).await,
            Err(TrustError::Changed)
        );
        assert!(trust.admit().is_ok() && is_empty(&folder));
    }
    assert!(records.record(PROFILE).unwrap().unwrap() == kept);

    let shown = trust.forget_subject().unwrap();
    trust
        .accept_rotation(key.rotation(3, &HubKey::new()))
        .await
        .unwrap();
    assert_eq!(
        trust.forget_shown(shown, NOTHING_ELSE).await,
        Err(TrustError::Changed),
        "the window showed another hub key"
    );
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn forgetting_goes_on_without_its_caller() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let folder = own(&folders, "own");
    let trust = marking(&records, PROFILE, &folder).await;
    let shown = trust.forget_subject().unwrap();
    let running = trust.admit().unwrap();
    let asking = tokio::spawn({
        let trust = trust.clone();
        async move { trust.forget_shown(shown, NOTHING_ELSE).await }
    });
    while trust.forget_subject() != Some(ForgetSubject::Unfinished) {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(!is_empty(&folder), "nothing says that it has begun");
    asking.abort();
    assert!(asking.await.unwrap_err().is_cancelled());
    drop(running);
    // This waits for its turn.
    trust.begin_pairing(key.pin()).await.unwrap();
    assert!(is_empty(&folder));
    assert_eq!(hub.stop().accepted, 0);
}

#[tokio::test]
async fn what_else_is_kept_about_the_hub_goes_before_the_profile_is_free_again() {
    let (records, key, folders) = (TestStore::new(), HubKey::new(), Folder::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([])).await;
    let folder = own(&folders, "own");
    let trust = marking(&records, PROFILE, &folder).await;
    let shown = trust.forget_subject().unwrap();
    let refused = trust.forget_shown(shown, || Err("DYTEST_STAYED")).await;
    assert_eq!(refused, Err(TrustError::Forgetting));
    assert!(records.record(PROFILE).unwrap().is_none() && !is_empty(&folder));
    assert_eq!(trust.forget_subject(), Some(ForgetSubject::Unfinished));

    let trust = marking(&records, PROFILE, &folder).await;
    let broken = trust.forget_shown(ForgetSubject::Unfinished, || panic!("synthetic break"));
    assert!(broken.await.is_err());
    assert_eq!(trust.forget_subject(), Some(ForgetSubject::Unfinished));
    let (gone, at_the_time) = (records.clone(), folder.clone());
    trust
        .forget_shown(ForgetSubject::Unfinished, move || {
            assert!(gone.record(PROFILE).unwrap().is_none());
            assert!(!is_empty(&at_the_time), "a restart now would not know");
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert!(is_empty(&folder));
    assert_eq!(hub.stop().accepted, 0);
}
