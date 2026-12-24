//! Synthetic records only. No operating-system store is opened.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use draftyak_protocol::statements::{admin::AdminStatement, common::MAX_SAFE};
use zeroize::Zeroizing;

use super::{HubPairing, HubRecord, PairedHub, SigningError};
use crate::{
    key_store::{
        HubKeyRotation, MAX_RECORD_BYTES, NativeStore, RecordStore, RotationError, StoreError,
        testing::TestStore,
    },
    payload::MAX_PAYLOAD_LENGTH,
    statements::{PreparedStatement, RetainedStatement, StatementError},
};

const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const PROFILE: &str = "dytest-paired";
const ROTATIONS: &str =
    include_str!("../../../../../spec/vectors/statements/hub-key-rotate.v1.json");

fn addresses(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}
fn pairing(epoch: u64) -> HubPairing {
    HubPairing::new(
        DEVICE,
        epoch,
        &addresses(&["192.0.2.10:7443", "hub.example.test:7443"]),
    )
    .unwrap()
}
fn loaded(store: &NativeStore) -> PairedHub {
    match store.load_hub().unwrap() {
        HubRecord::Paired(hub) => hub,
        HubRecord::Unfinished(_) => panic!("the record holds no paired hub"),
    }
}
fn record(records: &TestStore) -> Vec<u8> {
    records.record(PROFILE).unwrap().unwrap().to_vec()
}

#[test]
fn a_completed_pairing_reloads_with_the_same_keys_pin_and_facts() {
    let records = TestStore::new();
    let attempted = records
        .open(PROFILE)
        .unwrap()
        .prepare_identity([7; 32])
        .unwrap();
    let paired = records
        .open(PROFILE)
        .unwrap()
        .complete_pairing(&attempted, &pairing(3))
        .unwrap();
    for hub in [paired, loaded(&records.open(PROFILE).unwrap())] {
        assert_eq!(hub.identity().hub_pin(), [7; 32]);
        assert!(hub.identity().transport_spki_hash() == attempted.transport_spki_hash());
        assert!(hub.identity().signing_public_key() == attempted.signing_public_key());
        assert_eq!(hub.pairing(), &pairing(3));
        assert_eq!(hub.pairing().device_id(), DEVICE);
        assert_eq!(hub.pairing().epoch(), 3);
        assert_eq!(
            hub.pairing().addresses(),
            addresses(&["192.0.2.10:7443", "hub.example.test:7443"])
        );
        assert_eq!(hub.hub_id(), "DYK-0707-0707-0707-0707");
        assert_eq!(
            format!("{hub:?} {:?}", hub.pairing()),
            "PairedHub([redacted]) HubPairing([redacted])"
        );
    }
    let identity = records.open(PROFILE).unwrap().load_identity().unwrap();
    assert!(identity.transport_spki_hash() == attempted.transport_spki_hash());
}

#[test]
fn keys_without_a_completed_pairing_are_not_a_paired_hub() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    assert!(matches!(store.load_hub(), Err(StoreError::Missing)));
    let created = store.create_identity([9; 32]).unwrap();
    let HubRecord::Unfinished(identity) = store.load_hub().unwrap() else {
        panic!("created keys alone must not count as a paired hub");
    };
    assert!(identity.transport_spki_hash() == created.transport_spki_hash());
    assert!(
        String::from_utf8(record(&records))
            .unwrap()
            .ends_with(",\"v\":1}")
    );
}

#[test]
fn pairing_facts_outside_the_contract_are_refused() {
    let nine: Vec<String> = (1..=9).map(|n| format!("192.0.2.{n}:7443")).collect();
    for (device, epoch, listed) in [
        ("", 1, vec![]),
        ("01jaz3w3b6q8m2v0g5t9k4x7rh", 1, vec![]),
        ("81JAZ3W3B6Q8M2V0G5T9K4X7RH", 1, vec![]),
        ("01JAZ3W3B6Q8M2V0G5T9K4X7RHH", 1, vec![]),
        (DEVICE, MAX_SAFE + 1, vec![]),
        (DEVICE, 1, addresses(&["192.0.2.10"])),
        (DEVICE, 1, addresses(&["0.0.0.0:7443"])),
        (DEVICE, 1, addresses(&["https://hub.example.test:7443"])),
        (
            DEVICE,
            1,
            addresses(&["192.0.2.10:7443", "192.0.2.10:7443"]),
        ),
        (DEVICE, 1, nine),
    ] {
        assert_eq!(
            HubPairing::new(device, epoch, &listed),
            Err(StoreError::InvalidInput)
        );
    }
    assert!(HubPairing::new(DEVICE, 0, &[]).is_ok());
}

#[test]
fn the_longest_accepted_addresses_still_fit_the_record() {
    let mut listed: Vec<String> = (0..8)
        .map(|n| format!("{n}{}.{}:65535", "a".repeat(62), "b".repeat(55)))
        .collect();
    assert_eq!(
        listed.iter().map(String::len).sum::<usize>(),
        MAX_PAYLOAD_LENGTH
    );
    let longest = HubPairing::new(DEVICE, MAX_SAFE, &listed).unwrap();
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let attempted = store.prepare_identity([7; 32]).unwrap();
    drop(store.complete_pairing(&attempted, &longest).unwrap());
    assert!(record(&records).len() <= MAX_RECORD_BYTES);
    assert_eq!(loaded(&store).pairing(), &longest);

    listed[7] = listed[7].replace(":65535", "b:65535");
    assert_eq!(
        HubPairing::new(DEVICE, MAX_SAFE, &listed),
        Err(StoreError::InvalidInput)
    );
}

#[test]
fn a_new_attempt_replaces_only_keys_whose_pairing_never_completed() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let first = store.prepare_identity([1; 32]).unwrap();
    let second = store.prepare_identity([2; 32]).unwrap();
    assert!(first.transport_spki_hash() != second.transport_spki_hash());
    assert!(first.signing_public_key() != second.signing_public_key());
    assert_eq!(store.load_identity().unwrap().hub_pin(), [2; 32]);

    drop(store.complete_pairing(&second, &pairing(1)).unwrap());
    let paired = record(&records);
    assert!(matches!(
        store.prepare_identity([3; 32]),
        Err(StoreError::AlreadyExists)
    ));
    assert!(matches!(
        store.create_identity([3; 32]),
        Err(StoreError::AlreadyExists)
    ));
    assert!(record(&records) == paired, "a paired hub was replaced");

    records.fail_reads(true).unwrap();
    assert!(matches!(
        store.prepare_identity([3; 32]),
        Err(StoreError::Unavailable)
    ));
    records.fail_reads(false).unwrap();
    assert!(record(&records) == paired, "a paired hub was replaced");
}

#[test]
fn completion_needs_the_attempts_own_keys_and_happens_once() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let elsewhere = TestStore::new();
    let stranger = elsewhere
        .open(PROFILE)
        .unwrap()
        .prepare_identity([1; 32])
        .unwrap();
    assert!(matches!(
        store.complete_pairing(&stranger, &pairing(1)),
        Err(StoreError::Missing)
    ));
    let replaced = store.prepare_identity([1; 32]).unwrap();
    let attempted = store.prepare_identity([1; 32]).unwrap();
    let unfinished = record(&records);
    for other in [&stranger, &replaced] {
        assert!(matches!(
            store.complete_pairing(other, &pairing(1)),
            Err(StoreError::InvalidInput)
        ));
    }
    assert!(
        record(&records) == unfinished,
        "other keys completed the pairing"
    );

    drop(store.complete_pairing(&attempted, &pairing(1)).unwrap());
    let paired = record(&records);
    let again = store.complete_pairing(&attempted, &pairing(1)).unwrap();
    assert_eq!(again.pairing(), &pairing(1));
    for refused in [
        store.complete_pairing(&attempted, &pairing(2)),
        store.complete_pairing(&stranger, &pairing(1)),
    ] {
        assert!(matches!(refused, Err(StoreError::AlreadyExists)));
    }
    assert!(record(&records) == paired, "a completed pairing changed");
}

#[test]
fn only_a_later_epoch_of_the_stored_hub_is_recorded() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let attempted = store.prepare_identity([1; 32]).unwrap();
    let first = store.complete_pairing(&attempted, &pairing(4)).unwrap();
    let paired = record(&records);
    for epoch in [0, 3, 4, MAX_SAFE + 1] {
        assert!(matches!(
            store.advance_epoch(&first, epoch),
            Err(StoreError::InvalidInput)
        ));
    }
    assert!(record(&records) == paired, "a refused epoch was recorded");

    let second = store.advance_epoch(&first, 6).unwrap();
    assert_eq!(second.pairing().epoch(), 6);
    assert_eq!(loaded(&store).pairing(), &pairing(6));
    assert!(second.identity().transport_spki_hash() == first.identity().transport_spki_hash());
    assert!(matches!(
        store.advance_epoch(&first, 7),
        Err(StoreError::InvalidInput)
    ));
    assert_eq!(loaded(&store).pairing().epoch(), 6);
}

#[test]
fn altered_or_mixed_records_are_corrupt_and_kept() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let attempted = store.prepare_identity([1; 32]).unwrap();
    let unfinished = String::from_utf8(record(&records)).unwrap();
    drop(store.complete_pairing(&attempted, &pairing(3)).unwrap());
    let paired = String::from_utf8(record(&records)).unwrap();
    let altered = |text: &str, from: &str, to: &str| {
        assert_eq!(text.matches(from).count(), 1, "{from}");
        text.replace(from, to)
    };
    for text in [
        altered(&unfinished, "\"v\":1", "\"v\":2"),
        altered(
            &unfinished,
            "\"signingKey\"",
            "\"pairing\":null,\"signingKey\"",
        ),
        altered(&paired, "\"v\":2", "\"v\":1"),
        altered(&paired, "\"v\":2", "\"v\":3"),
        altered(&paired, "\"epoch\":3", "\"epoch\":3,\"extra\":true"),
        altered(&paired, "\"epoch\":3", "\"epoch\":-1"),
        altered(&paired, "\"epoch\":3", "\"epoch\":3.5"),
        altered(&paired, "\"epoch\":3", "\"epoch\":9007199254740992"),
        altered(&paired, "\"epoch\":3", "\"epoch\":\"3\""),
        altered(&paired, DEVICE, &DEVICE.to_ascii_lowercase()),
        altered(&paired, "192.0.2.10:7443", "hub.example.test:7443"),
        altered(&paired, "192.0.2.10:7443", "192.0.2.10"),
        altered(&paired, "{\"hid\"", "{ \"hid\""),
    ] {
        records.replace_record(PROFILE, text.as_bytes()).unwrap();
        assert!(
            matches!(store.load_hub(), Err(StoreError::Corrupt)),
            "{text}"
        );
        assert!(matches!(store.load_identity(), Err(StoreError::Corrupt)));
        assert!(matches!(
            store.prepare_identity([1; 32]),
            Err(StoreError::Corrupt)
        ));
        assert!(matches!(
            store.complete_pairing(&attempted, &pairing(3)),
            Err(StoreError::Corrupt)
        ));
        assert!(
            record(&records) == text.as_bytes(),
            "a corrupt record was replaced"
        );
    }
}

/// One record whose owner stops during a change: before its write lands, or right after it.
struct Interrupted {
    value: Mutex<Option<Zeroizing<Vec<u8>>>>,
    write_lands: AtomicBool,
    stopped: AtomicBool,
}
impl RecordStore for Interrupted {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        if self.stopped.load(Ordering::SeqCst) {
            return Err(StoreError::Unavailable);
        }
        Ok(self.value.lock().unwrap().clone())
    }
    fn write(&self, bytes: &[u8]) -> Result<(), StoreError> {
        self.stopped.store(true, Ordering::SeqCst);
        if !self.write_lands.load(Ordering::SeqCst) {
            return Err(StoreError::WriteFailed);
        }
        *self.value.lock().unwrap() = Some(Zeroizing::new(bytes.to_vec()));
        Ok(())
    }
    fn remove(&self) -> Result<(), StoreError> {
        panic!("a change must not remove the record")
    }
}

/// The contract's own example, signed by the key whose hash is the returned pin.
fn example_rotation() -> ([u8; 32], HubKeyRotation) {
    use sha2::{Digest, Sha256};
    let document: serde_json::Value = serde_json::from_str(ROTATIONS).unwrap();
    let case = document["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == "valid")
        .unwrap();
    let text = |name: &str| case[name].as_str().unwrap();
    let received = text("receivedHex");
    let statement: Vec<u8> = (0..received.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&received[at..at + 2], 16).unwrap())
        .collect();
    let key = draftyak_protocol::sign::base64url_decode(text("publicKeySpki")).unwrap();
    (
        Sha256::digest(&key).into(),
        HubKeyRotation::new(text("publicKeySpki"), &statement, text("signature")).unwrap(),
    )
}

#[test]
fn an_interrupted_change_leaves_the_old_record_or_the_new_one() {
    let (pin, rotation) = example_rotation();
    let records = TestStore::new();
    let prepared = records
        .open(PROFILE)
        .unwrap()
        .prepare_identity(pin)
        .unwrap();
    let unfinished = record(&records);
    let first = records
        .open(PROFILE)
        .unwrap()
        .complete_pairing(&prepared, &pairing(1))
        .unwrap();
    let paired = record(&records);

    type Change<'a> = Box<dyn Fn(&NativeStore) -> bool + 'a>;
    let changes: [(&[u8], Change<'_>); 4] = [
        (
            &unfinished,
            Box::new(|store| store.prepare_identity([5; 32]).is_err()),
        ),
        (
            &unfinished,
            Box::new(|store| store.complete_pairing(&prepared, &pairing(1)).is_err()),
        ),
        (
            &paired,
            Box::new(|store| store.advance_epoch(&first, 2).is_err()),
        ),
        (
            &paired,
            Box::new(|store| {
                matches!(
                    store.accept_rotation(&rotation),
                    Err(RotationError::Store(_))
                )
            }),
        ),
    ];
    for (at, (before, change)) in changes.iter().enumerate() {
        for write_lands in [false, true] {
            let record = Arc::new(Interrupted {
                value: Mutex::new(Some(Zeroizing::new(before.to_vec()))),
                write_lands: AtomicBool::new(write_lands),
                stopped: AtomicBool::new(false),
            });
            let store = NativeStore {
                record: record.clone(),
            };
            assert!(change(&store), "change {at} reported success");
            record.stopped.store(false, Ordering::SeqCst);
            let after = record.value.lock().unwrap().clone().unwrap();
            assert_eq!(after.as_slice() != *before, write_lands, "change {at}");
            match (at, write_lands, store.load_hub().unwrap()) {
                (0 | 1, false, HubRecord::Unfinished(identity)) => {
                    assert_eq!(identity.hub_pin(), pin);
                }
                (0, true, HubRecord::Unfinished(identity)) => {
                    assert_eq!(identity.hub_pin(), [5; 32]);
                }
                (1, true, HubRecord::Paired(hub)) | (2 | 3, false, HubRecord::Paired(hub)) => {
                    assert_eq!(hub.identity().hub_pin(), pin);
                    assert_eq!(hub.pairing().epoch(), 1);
                }
                (2, true, HubRecord::Paired(hub)) => assert_eq!(hub.pairing().epoch(), 2),
                (3, true, HubRecord::Paired(hub)) => {
                    assert!(hub.identity().hub_pin() != pin);
                    assert!(
                        hub.identity().signing_public_key()
                            == first.identity().signing_public_key()
                    );
                }
                _ => panic!("change {at} left an unexpected record"),
            }
        }
    }
}

#[test]
fn a_mangled_or_refused_write_is_never_reported_as_a_change() {
    let (pin, rotation) = example_rotation();
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let prepared = store.prepare_identity(pin).unwrap();
    let hub = store.complete_pairing(&prepared, &pairing(1)).unwrap();
    let paired = record(&records);

    records.fail_writes(true).unwrap();
    assert_eq!(
        store.accept_rotation(&rotation).unwrap_err(),
        RotationError::Store(StoreError::WriteFailed)
    );
    assert_eq!(
        store.advance_epoch(&hub, 2).unwrap_err(),
        StoreError::WriteFailed
    );
    assert!(
        record(&records) == paired,
        "a refused write changed the record"
    );
    records.fail_writes(false).unwrap();

    records.corrupt_writes(true).unwrap();
    assert_eq!(
        store.accept_rotation(&rotation).unwrap_err(),
        RotationError::Store(StoreError::WriteFailed)
    );
    records.corrupt_writes(false).unwrap();
    assert!(matches!(store.load_hub(), Err(StoreError::Corrupt)));
    assert_eq!(
        store.accept_rotation(&rotation).unwrap_err(),
        RotationError::Store(StoreError::Corrupt)
    );
}

#[test]
fn a_paired_hub_signs_only_for_its_own_hub_device_and_epoch() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let attempted = store.prepare_identity([0xaa; 32]).unwrap();
    let hub = store.complete_pairing(&attempted, &pairing(3)).unwrap();
    let statement = |hub: &str, device: &str, epoch: u64| {
        PreparedStatement::from_statement(RetainedStatement::Admin(AdminStatement {
            v: 1,
            hub: hub.repeat(64),
            epoch,
            device: device.to_owned(),
            nonce: "AAECAwQFBgcICQoLDA0ODw".to_owned(),
            iat: 1_792_342_800_000,
            exp: 1_792_342_920_000,
            op: "01JAZ3W3B6Q8M2V0G5T9K4X7RJ".to_owned(),
            kind: "account.disconnect".to_owned(),
            digest: "b".repeat(64),
        }))
        .unwrap()
    };
    let own = statement("a", DEVICE, 3);
    let signed = hub.sign(&own).unwrap();
    assert_eq!(signed.bytes(), own.bytes());
    for (refused, error, code) in [
        (
            statement("a", "01JAZ3W3B6Q8M2V0G5T9K4X7RK", 3),
            SigningError::OtherDevice,
            "STATEMENT_OTHER_DEVICE",
        ),
        (
            statement("a", DEVICE, 2),
            SigningError::OtherEpoch,
            "STATEMENT_OTHER_EPOCH",
        ),
        (
            statement("a", DEVICE, 4),
            SigningError::OtherEpoch,
            "STATEMENT_OTHER_EPOCH",
        ),
        (
            statement("b", DEVICE, 3),
            SigningError::Statement(StatementError::OtherHub),
            "STATEMENT_OTHER_HUB",
        ),
    ] {
        let refusal = hub.sign(&refused).unwrap_err();
        assert_eq!(refusal, error);
        assert_eq!(refusal.code(), code);
        assert!(!refusal.to_string().is_empty());
    }
}
