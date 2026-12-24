//! Synthetic stores and keys only. No operating-system store or connection is opened.

use std::{
    future::pending,
    pin::pin,
    sync::Arc,
    task::{Context, Waker},
    time::Duration,
};

use draftyak_transport::{
    key_store::{HubPairing, RotationError, SigningError, StoreError, testing::TestStore},
    statements::PreparedStatement,
};

use super::{HubStanding, HubTrust, TrustError};
use crate::transport_adapter::tests::{DEVICE, PROFILE, hub::HubKey, opened};

async fn paired(records: &TestStore, key: &HubKey) -> HubTrust {
    let trust = opened(records, PROFILE).await;
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let pairing = HubPairing::new(DEVICE, 3, &["192.0.2.10:7443".to_owned()]).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();
    trust
}
fn pin(trust: &HubTrust) -> [u8; 32] {
    trust.admit().unwrap().hub().identity().hub_pin()
}
fn record(records: &TestStore) -> Vec<u8> {
    records.record(PROFILE).unwrap().unwrap().to_vec()
}

#[tokio::test]
async fn a_profile_is_paired_once_and_stays_paired_after_a_restart() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let trust = opened(&records, PROFILE).await;
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert_eq!(trust.admit().err(), Some(TrustError::NotPaired));
    let abandoned = trust.begin_pairing([1; 32]).await.unwrap();
    assert_eq!(trust.standing(), HubStanding::Unpaired);
    assert_eq!(
        opened(&records, PROFILE).await.standing(),
        HubStanding::Unpaired
    );

    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let certificate = attempted.transport_spki_hash();
    let pairing = HubPairing::new(DEVICE, 3, &[]).unwrap();
    assert_eq!(
        trust.complete_pairing(abandoned, pairing.clone()).await,
        Err(TrustError::Store(StoreError::InvalidInput))
    );
    trust.complete_pairing(attempted, pairing).await.unwrap();
    let before = record(&records);
    for trust in [trust, opened(&records, PROFILE).await] {
        let HubStanding::Paired(name) = trust.standing() else {
            panic!("the profile is paired");
        };
        assert!(name.starts_with("DYK-") && name.len() == 23, "{name}");
        assert_eq!(format!("{trust:?}"), "HubTrust([redacted])");
        let admission = trust.admit().unwrap();
        assert_eq!(admission.hub().identity().hub_pin(), key.pin());
        assert!(admission.hub().identity().transport_spki_hash() == certificate);
        let refusal = trust.begin_pairing([2; 32]).await.unwrap_err();
        assert_eq!(refusal, TrustError::AlreadyPaired);
        assert_eq!(refusal.code(), "HUB_ALREADY_PAIRED");
    }
    assert!(record(&records) == before, "a paired hub was replaced");
}

#[tokio::test]
async fn only_the_trusted_hubs_own_notice_changes_the_key_and_ends_the_old_uses() {
    let (records, first, second, stranger) = (
        TestStore::new(),
        HubKey::new(),
        HubKey::new(),
        HubKey::new(),
    );
    let trust = paired(&records, &first).await;
    let before = record(&records);
    let admission = trust.admit().unwrap();
    for (notice, error) in [
        (stranger.rotation(3, &second), RotationError::UntrustedKey),
        (first.rotation(2, &second), RotationError::WrongEpoch),
        (first.rotation(4, &second), RotationError::WrongEpoch),
        (first.rotation(3, &first), RotationError::SuccessorRefused),
    ] {
        assert_eq!(
            trust.accept_rotation(notice).await,
            Err(TrustError::Rotation(error))
        );
    }
    assert!(record(&records) == before, "a refused notice was stored");
    assert_eq!(admission.run(async { 7 }).await, Ok(7));

    let notice = first.rotation(3, &second);
    trust.accept_rotation(notice.clone()).await.unwrap();
    assert_eq!(admission.run(async { 7 }).await, Err(TrustError::Changed));
    assert_eq!(pin(&trust), second.pin());
    assert_eq!(pin(&opened(&records, PROFILE).await), second.pin());
    let refusal = trust.accept_rotation(notice).await.unwrap_err();
    assert_eq!(refusal.code(), "HUB_KEY_NOTICE_REPEATED");
    assert_eq!(
        trust.accept_rotation(first.rotation(3, &stranger)).await,
        Err(TrustError::Rotation(RotationError::UntrustedKey))
    );
    assert_eq!(pin(&trust), second.pin());
}

#[tokio::test]
async fn of_two_competing_successors_one_is_trusted_everywhere() {
    let (records, first) = (TestStore::new(), HubKey::new());
    let (left, right) = (HubKey::new(), HubKey::new());
    let trust = paired(&records, &first).await;
    let outcomes = tokio::join!(
        trust.accept_rotation(first.rotation(3, &left)),
        trust.accept_rotation(first.rotation(3, &right))
    );
    let expected = match outcomes {
        (Ok(()), Err(TrustError::Rotation(RotationError::UntrustedKey))) => left.pin(),
        (Err(TrustError::Rotation(RotationError::UntrustedKey)), Ok(())) => right.pin(),
        other => panic!("{other:?}"),
    };
    assert_eq!(pin(&trust), expected);
    assert_eq!(pin(&opened(&records, PROFILE).await), expected);
}

#[tokio::test]
async fn a_store_failure_keeps_the_old_key_or_admits_nothing() {
    let (records, first, second) = (TestStore::new(), HubKey::new(), HubKey::new());
    let trust = paired(&records, &first).await;
    let admission = trust.admit().unwrap();

    records.fail_writes(true).unwrap();
    assert_eq!(
        trust.accept_rotation(first.rotation(3, &second)).await,
        Err(TrustError::Store(StoreError::WriteFailed))
    );
    records.fail_writes(false).unwrap();
    assert_eq!(pin(&trust), first.pin());
    assert_eq!(admission.run(async { 7 }).await, Ok(7));

    records.corrupt_writes(true).unwrap();
    assert_eq!(
        trust.accept_rotation(first.rotation(3, &second)).await,
        Err(TrustError::Store(StoreError::WriteFailed))
    );
    records.corrupt_writes(false).unwrap();
    let corrupt = TrustError::Store(StoreError::Corrupt);
    assert_eq!(trust.standing(), HubStanding::Unavailable(corrupt));
    assert_eq!(trust.admit().err(), Some(corrupt));
    assert_eq!(admission.run(async { 7 }).await, Err(TrustError::Changed));
    assert_eq!(trust.begin_pairing([2; 32]).await.err(), Some(corrupt));
    assert_eq!(trust.reload().await, Err(corrupt));
    assert_eq!(opened(&records, PROFILE).await.admit().err(), Some(corrupt));
}

#[tokio::test]
async fn a_change_finishes_even_when_its_caller_stops_waiting() {
    let (records, first, second) = (TestStore::new(), HubKey::new(), HubKey::new());
    let trust = paired(&records, &first).await;
    let admission = trust.admit().unwrap();
    {
        let mut change = pin!(trust.accept_rotation(first.rotation(3, &second)));
        let _ = change
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()));
    }
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), admission.run(pending::<()>())).await,
        Ok(Err(TrustError::Changed))
    );
    assert_eq!(pin(&trust), second.pin());
    assert_eq!(pin(&opened(&records, PROFILE).await), second.pin());
}

#[tokio::test]
async fn a_change_that_breaks_off_admits_nothing_until_the_record_is_read_again() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let trust = paired(&records, &key).await;
    let admission = trust.admit().unwrap();
    let turn = trust.turn().await;
    {
        let mut change = pin!(trust.finish::<()>(turn, |_| panic!("synthetic break")));
        let _ = change
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()));
    }
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), admission.run(pending::<()>())).await,
        Ok(Err(TrustError::Changed))
    );
    let unavailable = TrustError::Store(StoreError::Unavailable);
    assert_eq!(trust.standing(), HubStanding::Unavailable(unavailable));
    assert_eq!(trust.admit().err(), Some(unavailable));
    trust.reload().await.unwrap();
    assert_eq!(pin(&trust), key.pin());

    let turn = trust.turn().await;
    let broken = trust
        .finish::<()>(turn, |_| panic!("synthetic break"))
        .await;
    assert_eq!(broken, Err(unavailable));
}

#[tokio::test]
async fn only_statements_for_this_hub_device_and_epoch_are_signed() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let trust = paired(&records, &key).await;
    let hub: String = key.pin().iter().map(|byte| format!("{byte:02x}")).collect();
    let prepared = |hub: &str, device: &str, epoch: u64| {
        let text = format!(
            r#"{{"device":"{device}","digest":"{}","epoch":{epoch},"exp":1792342920000,"hub":"{hub}","iat":1792342800000,"kind":"account.disconnect","nonce":"AAECAwQFBgcICQoLDA0ODw","op":"01JAZ3W3B6Q8M2V0G5T9K4X7RJ","v":1}}"#,
            "b".repeat(64)
        );
        PreparedStatement::from_received("admin.v1", text.as_bytes()).unwrap()
    };
    let own = prepared(&hub, DEVICE, 3);
    assert_eq!(trust.sign(&own).unwrap().bytes(), own.bytes());
    for (statement, code) in [
        (prepared(&"c".repeat(64), DEVICE, 3), "STATEMENT_OTHER_HUB"),
        (
            prepared(&hub, "01JAZ3W3B6Q8M2V0G5T9K4X7RK", 3),
            "STATEMENT_OTHER_DEVICE",
        ),
        (prepared(&hub, DEVICE, 2), "STATEMENT_OTHER_EPOCH"),
    ] {
        let refusal = trust.sign(&statement).unwrap_err();
        assert!(matches!(
            refusal,
            TrustError::Signing(
                SigningError::Statement(_) | SigningError::OtherDevice | SigningError::OtherEpoch
            )
        ));
        assert_eq!(refusal.code(), code);
    }
    trust.forget().await.unwrap();
    assert_eq!(trust.sign(&own).err(), Some(TrustError::NotPaired));
}

#[tokio::test]
async fn an_admitted_use_ends_with_its_trust_and_never_returns_a_late_result() {
    let (records, first, second) = (TestStore::new(), HubKey::new(), HubKey::new());
    let trust = paired(&records, &first).await;
    let admission = trust.admit().unwrap();
    let held = Arc::new(());
    let work = {
        let held = held.clone();
        async move {
            let _held = held;
            pending::<()>().await;
        }
    };
    let (ended, accepted) = tokio::join!(
        admission.run(work),
        trust.accept_rotation(first.rotation(3, &second))
    );
    accepted.unwrap();
    assert_eq!(ended, Err(TrustError::Changed));
    assert_eq!(
        Arc::strong_count(&held),
        1,
        "the ended work was not dropped"
    );
    assert_eq!(
        admission
            .run(async { panic!("late work must not start") })
            .await,
        Err::<(), _>(TrustError::Changed)
    );
}
