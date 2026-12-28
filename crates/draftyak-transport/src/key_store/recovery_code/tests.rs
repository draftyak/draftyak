use super::{NativeRecoveryCodeStore, RECORD_BYTES, RecoveryCode, RecoveryStage};
use crate::key_store::{RecordStore, StoreError, testing::TestStore};
use serde_json::Value;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use zeroize::Zeroizing;

// The hub's own readers open this capsule with the same code.
const VECTOR: &str =
    include_str!("../../../../../apps/hub/test/recovery/fixtures/recovery-capsule-v1.json");
const ENTRY: &str = "dytest-recovery";

fn code_bytes(hex: &str) -> [u8; 20] {
    crate::codec::unhex(hex).unwrap()
}
fn record(stage: u8, code: &[u8]) -> Vec<u8> {
    [&[stage], code].concat()
}
fn text(code: &RecoveryCode) -> String {
    code.groups()
        .each_ref()
        .map(|group| group.as_str())
        .join("-")
}
fn stored(records: &TestStore) -> Option<Vec<u8>> {
    let bytes = records.record(ENTRY).unwrap();
    bytes.map(|bytes| bytes.to_vec())
}
fn failure<T: std::fmt::Debug>(result: Result<T, StoreError>) -> StoreError {
    result.expect_err("the store must refuse")
}

#[test]
fn the_code_reads_as_the_hub_writes_it() {
    let vector: Value = serde_json::from_str(VECTOR).unwrap();
    let bytes = code_bytes(vector["codeHex"].as_str().unwrap());
    let records = TestStore::new();
    let store = records.open_recovery_code(ENTRY).unwrap();
    let offered = store
        .offer_with_random(|material| {
            *material = bytes;
            Ok(())
        })
        .unwrap();
    assert_eq!(offered.bytes(), &bytes);
    assert_eq!(text(&offered), vector["recoveryCode"].as_str().unwrap());
    for (byte, expected) in [
        (0x00, "AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA"),
        (0xff, "7777-7777-7777-7777-7777-7777-7777-7777"),
    ] {
        let code = RecoveryCode(Zeroizing::new([byte; 20]));
        assert_eq!(text(&code), expected);
    }
}

#[test]
fn an_unconfirmed_code_is_the_same_at_every_start_and_gone_once_confirmed() {
    let records = TestStore::new();
    let store = records.open_recovery_code(ENTRY).unwrap();
    assert_eq!(failure(store.load()), StoreError::Missing);
    let first = *store.offer().unwrap().bytes();
    assert_ne!(first, [0; 20]);
    assert_eq!(stored(&records), Some(record(1, &first)));

    let restarted = records.open_recovery_code(ENTRY).unwrap();
    assert_eq!(restarted.offer().unwrap().bytes(), &first);
    restarted.settle().unwrap();
    assert_eq!(stored(&records), Some(record(2, &first)));
    restarted.settle().unwrap();
    let kept = store.load().unwrap();
    assert_eq!(kept.stage, RecoveryStage::Settled);
    assert_eq!(kept.code.bytes(), &first);

    store.forget().unwrap();
    assert_eq!(stored(&records), None);
    assert_eq!(failure(store.load()), StoreError::Missing);
    store.settle().unwrap();
    store.forget().unwrap();
    assert_eq!(stored(&records), None);
    assert_ne!(store.offer().unwrap().bytes(), &first);
}

#[test]
fn a_new_hub_gets_the_code_that_nobody_confirmed_for_the_last_one() {
    let records = TestStore::new();
    records
        .replace_record(ENTRY, &record(2, &[0x5a; 20]))
        .unwrap();
    let store = records.open_recovery_code(ENTRY).unwrap();
    let offered = store
        .offer_with_random(|_| panic!("a kept code needs no new one"))
        .unwrap();
    assert_eq!(offered.bytes(), &[0x5a; 20]);
    assert_eq!(stored(&records), Some(record(1, &[0x5a; 20])));
}

#[test]
fn a_damaged_entry_is_refused_until_a_hub_without_a_code_needs_one() {
    for damaged in [
        Vec::new(),
        vec![1],
        record(0, &[7; 20]),
        record(3, &[7; 20]),
        record(1, &[7; 19]),
        record(1, &[7; 21]),
        vec![0x31; RECORD_BYTES],
    ] {
        let records = TestStore::new();
        records.replace_record(ENTRY, &damaged).unwrap();
        let store = records.open_recovery_code(ENTRY).unwrap();
        assert_eq!(failure(store.load()), StoreError::Corrupt);
        assert_eq!(failure(store.settle()), StoreError::Corrupt);
        assert_eq!(stored(&records), Some(damaged));
        let fresh = *store.offer().unwrap().bytes();
        assert_eq!(stored(&records), Some(record(1, &fresh)));
        assert_eq!(store.offer().unwrap().bytes(), &fresh);
    }
}

#[test]
fn a_store_that_fails_gives_no_code() {
    let records = TestStore::new();
    let store = records.open_recovery_code(ENTRY).unwrap();
    records.fail_writes(true).unwrap();
    assert_eq!(failure(store.offer()), StoreError::WriteFailed);
    records.fail_writes(false).unwrap();
    records.corrupt_writes(true).unwrap();
    assert_eq!(failure(store.offer()), StoreError::WriteFailed);
    records.corrupt_writes(false).unwrap();
    store.offer().unwrap();

    records.fail_reads(true).unwrap();
    for refused in [
        failure(store.load()),
        failure(store.offer()),
        failure(store.settle()),
        failure(store.forget()),
    ] {
        assert_eq!(refused, StoreError::Unavailable);
    }
    records.fail_reads(false).unwrap();
    records.ignore_removes(true).unwrap();
    records.replace_record(ENTRY, &record(1, &[7; 20])).unwrap();
    assert_eq!(failure(store.forget()), StoreError::WriteFailed);
    assert_eq!(stored(&records), Some(record(1, &[7; 20])));
}

#[test]
fn a_locked_store_says_of_a_missing_code_only_that_it_is_missing() {
    let records = TestStore::new();
    let store = records.open_recovery_code(ENTRY).unwrap();
    records.lock(true).unwrap();
    assert_eq!(failure(store.load()), StoreError::Missing);
    assert_eq!(failure(store.offer()), StoreError::WriteFailed);
    store.forget().unwrap();
    records.lock(false).unwrap();
    let code = *store.offer().unwrap().bytes();
    records.lock(true).unwrap();
    assert_eq!(failure(store.load()), StoreError::Unavailable);
    assert_eq!(failure(store.offer()), StoreError::Unavailable);
    assert_eq!(failure(store.forget()), StoreError::WriteFailed);
    records.lock(false).unwrap();
    assert_eq!(store.load().unwrap().code.bytes(), &code);
}

#[test]
fn a_failed_random_source_stores_nothing() {
    let records = TestStore::new();
    let store = records.open_recovery_code(ENTRY).unwrap();
    let refused = store.offer_with_random(|material| {
        material.fill(9);
        Err(StoreError::InvalidKey)
    });
    assert_eq!(failure(refused), StoreError::InvalidKey);
    assert_eq!(stored(&records), None);
}

/// An entry that another writer creates between the two reads of an offer.
struct Appearing(AtomicUsize);
impl RecordStore for Appearing {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        let reads = self.0.fetch_add(1, Ordering::SeqCst);
        Ok((reads > 0).then(|| Zeroizing::new(record(1, &[3; 20]))))
    }
    fn write(&self, _: &[u8]) -> Result<(), StoreError> {
        panic!("another writer's code must stay")
    }
    fn remove(&self) -> Result<(), StoreError> {
        panic!("another writer's code must stay")
    }
}

#[test]
fn a_code_that_appears_meanwhile_is_never_overwritten() {
    let store = NativeRecoveryCodeStore {
        record: Arc::new(Appearing(AtomicUsize::new(0))),
    };
    assert_eq!(failure(store.offer()), StoreError::AlreadyExists);
    assert_eq!(store.offer().unwrap().bytes(), &[3; 20]);
}

#[test]
fn no_debug_output_holds_the_code() {
    let records = TestStore::new();
    let store = records.open_recovery_code(ENTRY).unwrap();
    let code = store.offer().unwrap();
    assert_eq!(format!("{code:?}"), "RecoveryCode([redacted])");
    assert_eq!(format!("{store:?}"), "NativeRecoveryCodeStore([redacted])");
    assert_eq!(
        format!("{:?}", store.load().unwrap()),
        "KeptRecoveryCode { code: RecoveryCode([redacted]), stage: Offered }"
    );
}

#[cfg(not(feature = "native-store"))]
#[test]
fn a_build_without_a_native_store_refuses_without_a_fallback() {
    let scope = crate::key_store::NativeProfileScope::default_profile();
    let refused = NativeRecoveryCodeStore::open_profile(&scope);
    assert_eq!(failure(refused), StoreError::Unavailable);
}

#[test]
fn a_random_code_is_a_new_one_each_time() {
    let codes = [(); 2].map(|()| RecoveryCode::random().unwrap());
    assert_ne!(codes[0].bytes(), codes[1].bytes());
}
