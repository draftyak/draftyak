//! Successor hub keys against a synthetic store. No operating-system store is opened.
#![cfg(feature = "mock-store")]

use std::sync::{Arc, Barrier};

use draftyak_protocol::{
    sign::{base64url_encode, sign, spki_der},
    statements::hub_key_rotate::{HubKeyRotateStatement, KeyUse},
};
use draftyak_transport::key_store::{
    HubKeyRotation, HubPairing, HubRecord, NativeStore, PairedHub, RotationError, StoreError,
    testing::TestStore,
};
use p256::{ecdsa::SigningKey, pkcs8::DecodePrivateKey};
use rcgen::{KeyPair, PKCS_ECDSA_P256_SHA256};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const VECTORS: &str = include_str!("../../../spec/vectors/statements/hub-key-rotate.v1.json");
const TYPE: &str = "hub-key-rotate.v1";
const PROFILE: &str = "dytest-rotation";
const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const NOW: u64 = 1_792_342_800_000;

struct HubKey(SigningKey);
impl HubKey {
    fn new() -> Self {
        let pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        Self(SigningKey::from_pkcs8_der(&pair.serialize_der()).unwrap())
    }
    fn spki(&self) -> String {
        base64url_encode(&spki_der(self.0.verifying_key()))
    }
    fn pin(&self) -> [u8; 32] {
        Sha256::digest(spki_der(self.0.verifying_key())).into()
    }
    fn statement(&self, epoch: u64, successor: &str) -> HubKeyRotateStatement {
        HubKeyRotateStatement {
            v: 1,
            hub: hex(&self.pin()),
            epoch,
            key_use: KeyUse::Identity,
            new_key: successor.to_owned(),
            iat: NOW,
        }
    }
    /// This key's own notice that `successor` replaces it.
    fn notice(&self, epoch: u64, successor: &str) -> HubKeyRotation {
        self.signed(&serde_json::to_value(self.statement(epoch, successor)).unwrap())
    }
    fn signed(&self, statement: &Value) -> HubKeyRotation {
        let bytes = draftyak_protocol::jcs::canonicalize(statement).unwrap();
        let signature = sign(&self.0, TYPE, statement).unwrap();
        HubKeyRotation::new(
            &self.spki(),
            bytes.as_bytes(),
            &base64url_encode(&signature),
        )
        .unwrap()
    }
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn unhex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}
fn paired(records: &TestStore, pin: [u8; 32], epoch: u64) -> NativeStore {
    let store = records.open(PROFILE).unwrap();
    let identity = store.prepare_identity(pin).unwrap();
    let pairing = HubPairing::new(DEVICE, epoch, &["192.0.2.10:7443".to_owned()]).unwrap();
    drop(store.complete_pairing(&identity, &pairing).unwrap());
    store
}
fn loaded(records: &TestStore) -> PairedHub {
    match records.open(PROFILE).unwrap().load_hub().unwrap() {
        HubRecord::Paired(hub) => hub,
        HubRecord::Unfinished(_) => panic!("the record holds no paired hub"),
    }
}
fn record(records: &TestStore) -> Vec<u8> {
    records.record(PROFILE).unwrap().unwrap().to_vec()
}

#[test]
fn the_trusted_keys_successor_replaces_only_the_pin_and_survives_a_restart() {
    let (outgoing, successor) = (HubKey::new(), HubKey::new());
    let records = TestStore::new();
    let store = paired(&records, outgoing.pin(), 7);
    let before = loaded(&records);

    let accepted = store
        .accept_rotation(&outgoing.notice(7, &successor.spki()))
        .unwrap();
    for hub in [accepted, loaded(&records)] {
        assert_eq!(hub.identity().hub_pin(), successor.pin());
        assert_eq!(hub.pairing(), before.pairing());
        assert!(
            hub.identity().transport_spki_hash() == before.identity().transport_spki_hash()
                && hub.identity().signing_public_key() == before.identity().signing_public_key(),
            "the device's own keys changed"
        );
        assert!(hub.hub_id() != before.hub_id());
    }
}

#[test]
fn every_shared_contract_case_is_accepted_or_leaves_the_pin_alone() {
    let document: Value = serde_json::from_str(VECTORS).unwrap();
    let cases = document["cases"].as_array().unwrap();
    let mut accepted = 0;
    for case in cases {
        let text = |name: &str| case[name].as_str().unwrap();
        let received = unhex(text("receivedHex"));
        let epoch = serde_json::from_slice::<Value>(&received)
            .ok()
            .and_then(|value| value["epoch"].as_u64())
            .unwrap_or(1);
        let signer = document["cases"][0]["publicKeySpki"].as_str().unwrap();
        let pin: [u8; 32] =
            Sha256::digest(draftyak_protocol::sign::base64url_decode(signer).unwrap()).into();
        let records = TestStore::new();
        let store = paired(&records, pin, epoch.min(9_007_199_254_740_991));
        let before = record(&records);
        let outcome = HubKeyRotation::new(text("publicKeySpki"), &received, text("signature"))
            .and_then(|notice| store.accept_rotation(&notice));
        if case["valid"] == true {
            accepted += 1;
            let successor: Value = serde_json::from_slice(&received).unwrap();
            let key =
                draftyak_protocol::sign::base64url_decode(successor["newKey"].as_str().unwrap())
                    .unwrap();
            assert_eq!(
                outcome.unwrap().identity().hub_pin(),
                <[u8; 32]>::from(Sha256::digest(key)),
                "{}",
                text("id")
            );
        } else {
            assert!(
                matches!(
                    outcome,
                    Err(RotationError::Invalid | RotationError::UntrustedKey)
                ),
                "{} was not refused",
                text("id")
            );
            assert!(record(&records) == before, "{} changed the pin", text("id"));
        }
    }
    assert!(accepted >= 2 && cases.len() - accepted >= 10);
}

#[test]
fn notices_that_the_stored_pin_does_not_prove_are_refused_with_fixed_codes() {
    let (outgoing, successor, stranger) = (HubKey::new(), HubKey::new(), HubKey::new());
    let records = TestStore::new();
    let store = paired(&records, outgoing.pin(), 7);
    let hub = loaded(&records);
    let before = record(&records);
    let statement = |change: &dyn Fn(&mut Value)| {
        let mut value = serde_json::to_value(outgoing.statement(7, &successor.spki())).unwrap();
        change(&mut value);
        outgoing.signed(&value)
    };
    let claimed = {
        let value = serde_json::to_value(outgoing.statement(7, &stranger.spki())).unwrap();
        let bytes = draftyak_protocol::jcs::canonicalize(&value).unwrap();
        let forged = sign(&stranger.0, TYPE, &value).unwrap();
        HubKeyRotation::new(
            &outgoing.spki(),
            bytes.as_bytes(),
            &base64url_encode(&forged),
        )
        .unwrap()
    };
    let other_type = {
        let value = serde_json::to_value(outgoing.statement(7, &successor.spki())).unwrap();
        let bytes = draftyak_protocol::jcs::canonicalize(&value).unwrap();
        let signature = sign(&outgoing.0, "admin.v1", &value).unwrap();
        HubKeyRotation::new(
            &outgoing.spki(),
            bytes.as_bytes(),
            &base64url_encode(&signature),
        )
        .unwrap()
    };
    for (name, notice, error, code) in [
        (
            "a stranger's own notice",
            stranger.notice(7, &successor.spki()),
            RotationError::UntrustedKey,
            "HUB_KEY_UNTRUSTED",
        ),
        (
            "a stranger's signature under the trusted key",
            claimed,
            RotationError::Invalid,
            "HUB_KEY_NOTICE_INVALID",
        ),
        (
            "the trusted key's signature on another type",
            other_type,
            RotationError::Invalid,
            "HUB_KEY_NOTICE_INVALID",
        ),
        (
            "a statement-key use",
            statement(&|value| value["keyUse"] = json!("statement")),
            RotationError::Invalid,
            "HUB_KEY_NOTICE_INVALID",
        ),
        (
            "an unknown member",
            statement(&|value| value["device"] = json!(DEVICE)),
            RotationError::Invalid,
            "HUB_KEY_NOTICE_INVALID",
        ),
        (
            "another version",
            statement(&|value| value["v"] = json!(2)),
            RotationError::Invalid,
            "HUB_KEY_NOTICE_INVALID",
        ),
        (
            "a successor that is no key",
            statement(&|value| value["newKey"] = json!("AAAA")),
            RotationError::Invalid,
            "HUB_KEY_NOTICE_INVALID",
        ),
        (
            "another hub",
            statement(&|value| value["hub"] = json!(hex(&stranger.pin()))),
            RotationError::OtherHub,
            "HUB_KEY_OTHER_HUB",
        ),
        (
            "an earlier epoch",
            outgoing.notice(6, &successor.spki()),
            RotationError::WrongEpoch,
            "HUB_KEY_WRONG_EPOCH",
        ),
        (
            "a later epoch",
            outgoing.notice(8, &successor.spki()),
            RotationError::WrongEpoch,
            "HUB_KEY_WRONG_EPOCH",
        ),
        (
            "the outgoing key again",
            outgoing.notice(7, &outgoing.spki()),
            RotationError::SuccessorRefused,
            "HUB_KEY_SUCCESSOR_REFUSED",
        ),
        (
            "this device's approval key",
            outgoing.notice(7, &base64url_encode(&hub.identity().signing_public_key())),
            RotationError::SuccessorRefused,
            "HUB_KEY_SUCCESSOR_REFUSED",
        ),
    ] {
        let refusal = store.accept_rotation(&notice).unwrap_err();
        assert_eq!(refusal, error, "{name}");
        assert_eq!(refusal.code(), code, "{name}");
        assert_eq!(notice.verify(&hub).unwrap_err(), error, "{name}");
        assert!(record(&records) == before, "{name} changed the record");
        assert_eq!(format!("{notice:?}"), "HubKeyRotation([redacted])");
        assert!(!refusal.to_string().is_empty());
    }
    assert!(
        store
            .accept_rotation(&outgoing.notice(7, &successor.spki()))
            .is_ok()
    );
}

#[test]
fn malformed_notices_are_refused_before_any_check() {
    let (outgoing, successor) = (HubKey::new(), HubKey::new());
    let value = serde_json::to_value(outgoing.statement(7, &successor.spki())).unwrap();
    let bytes = draftyak_protocol::jcs::canonicalize(&value).unwrap();
    let signature = base64url_encode(&sign(&outgoing.0, TYPE, &value).unwrap());
    let key = outgoing.spki();
    for (key, statement, signature) in [
        ("", bytes.as_bytes(), signature.as_str()),
        (&key[1..], bytes.as_bytes(), &signature),
        (&format!("{key}="), bytes.as_bytes(), &signature),
        (&key.replace(&key[4..5], "+"), bytes.as_bytes(), &signature),
        (&key, b"", &signature),
        (&key, &[b' '; 1025], &signature),
        (&key, bytes.as_bytes(), ""),
        (&key, bytes.as_bytes(), &signature[2..]),
        (&key, bytes.as_bytes(), &format!("{signature}AA")),
    ] {
        assert_eq!(
            HubKeyRotation::new(key, statement, signature).unwrap_err(),
            RotationError::Invalid
        );
    }
    assert!(HubKeyRotation::new(&key, bytes.as_bytes(), &signature).is_ok());
}

#[test]
fn replayed_and_competing_notices_cannot_move_the_pin_back_or_sideways() {
    let (first, second, third, rival) =
        (HubKey::new(), HubKey::new(), HubKey::new(), HubKey::new());
    let records = TestStore::new();
    let store = paired(&records, first.pin(), 7);
    let to_second = first.notice(7, &second.spki());
    let to_third = second.notice(7, &third.spki());

    assert_eq!(
        store.accept_rotation(&to_third).unwrap_err(),
        RotationError::UntrustedKey,
        "a later link cannot skip the one before it"
    );
    drop(store.accept_rotation(&to_second).unwrap());
    let refusal = store.accept_rotation(&to_second).unwrap_err();
    assert_eq!(refusal, RotationError::Repeated);
    assert_eq!(refusal.code(), "HUB_KEY_NOTICE_REPEATED");
    assert_eq!(
        store
            .accept_rotation(&first.notice(7, &rival.spki()))
            .unwrap_err(),
        RotationError::UntrustedKey,
        "a retired key cannot name another successor"
    );
    assert_eq!(loaded(&records).identity().hub_pin(), second.pin());

    drop(store.accept_rotation(&to_third).unwrap());
    let after = record(&records);
    for replay in [&to_second, &first.notice(7, &third.spki())] {
        assert!(store.accept_rotation(replay).is_err());
    }
    assert!(record(&records) == after, "a replay moved the pin");
    assert_eq!(loaded(&records).identity().hub_pin(), third.pin());
}

#[test]
fn of_two_simultaneous_successors_exactly_one_is_stored() {
    for _ in 0..8 {
        let (outgoing, left, right) = (HubKey::new(), HubKey::new(), HubKey::new());
        let records = TestStore::new();
        drop(paired(&records, outgoing.pin(), 7));
        let start = Arc::new(Barrier::new(2));
        let outcomes: Vec<_> = [&left, &right]
            .map(|successor| {
                let (records, start) = (records.clone(), start.clone());
                let notice = outgoing.notice(7, &successor.spki());
                std::thread::spawn(move || {
                    let store = records.open(PROFILE).unwrap();
                    start.wait();
                    store
                        .accept_rotation(&notice)
                        .map(|hub| hub.identity().hub_pin())
                })
            })
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        let won: Vec<_> = outcomes.iter().filter_map(|value| value.ok()).collect();
        assert_eq!(won, [loaded(&records).identity().hub_pin()]);
        assert!(outcomes.contains(&Err(RotationError::UntrustedKey)));
    }
}

#[test]
fn a_profile_without_a_readable_paired_hub_accepts_no_key() {
    let (outgoing, successor) = (HubKey::new(), HubKey::new());
    let notice = outgoing.notice(7, &successor.spki());
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let refusal = store.accept_rotation(&notice).unwrap_err();
    assert_eq!(refusal, RotationError::NotPaired);
    assert_eq!(refusal.code(), "HUB_KEY_NOT_PAIRED");
    assert!(records.record(PROFILE).unwrap().is_none());

    drop(store.prepare_identity(outgoing.pin()).unwrap());
    let unfinished = record(&records);
    assert_eq!(
        store.accept_rotation(&notice).unwrap_err(),
        RotationError::NotPaired
    );
    assert!(record(&records) == unfinished);

    records.fail_reads(true).unwrap();
    let refusal = store.accept_rotation(&notice).unwrap_err();
    assert_eq!(refusal, RotationError::Store(StoreError::Unavailable));
    assert_eq!(refusal.code(), "STORE_UNAVAILABLE");
    records.fail_reads(false).unwrap();

    store.forget_identity().unwrap();
    assert_eq!(
        store.accept_rotation(&notice).unwrap_err(),
        RotationError::NotPaired
    );
    assert!(records.record(PROFILE).unwrap().is_none());
}
