//! The stored hub on real pinned connections, before and after its key changes.
#![cfg(feature = "mock-store")]

#[path = "support/key-store-peer.rs"]
mod peer;

use std::net::SocketAddr;

use draftyak_protocol::{
    jcs,
    sign::{base64url_encode, sign, spki_der},
    statements::hub_key_rotate::{HubKeyRotateStatement, KeyUse},
};
use draftyak_transport::{
    Error,
    key_store::{
        HubKeyRotation, HubPairing, HubRecord, NativeStore, PairedHub, StoreError,
        testing::TestStore,
    },
    tls::DialError,
};
use p256::{ecdsa::SigningKey, pkcs8::DecodePrivateKey};
use peer::Plan;

const PROFILE: &str = "dytest-paired-hub";
const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";

fn key(plan: &Plan) -> SigningKey {
    SigningKey::from_pkcs8_der(&plan.key_der()).unwrap()
}
/// The outgoing hub's own notice that `successor` replaces its key.
fn notice(outgoing: &SigningKey, successor: &SigningKey, pin: [u8; 32]) -> HubKeyRotation {
    let spki = |key: &SigningKey| base64url_encode(&spki_der(key.verifying_key()));
    let statement = HubKeyRotateStatement {
        v: 1,
        hub: pin.iter().map(|byte| format!("{byte:02x}")).collect(),
        epoch: 1,
        key_use: KeyUse::Identity,
        new_key: spki(successor),
        iat: 1_792_342_800_000,
    };
    let bytes = jcs::canonicalize(&statement).unwrap();
    let signature = sign(outgoing, "hub-key-rotate.v1", &statement).unwrap();
    HubKeyRotation::new(
        &spki(outgoing),
        bytes.as_bytes(),
        &base64url_encode(&signature),
    )
    .unwrap()
}
fn stored(store: &NativeStore) -> PairedHub {
    match store.load_hub().unwrap() {
        HubRecord::Paired(hub) => hub,
        HubRecord::Unfinished(_) => panic!("the record holds no paired hub"),
    }
}
/// Pairs through a fresh store handle and reports the client certificate the hub must see.
fn paired(open: &dyn Fn() -> NativeStore, plan: Plan) -> (peer::Peer, [u8; 32]) {
    let attempted = open().prepare_identity(plan.pin()).unwrap();
    let transport = attempted.transport_spki_hash();
    let peer = plan.start(transport);
    let pairing = HubPairing::new(DEVICE, 1, &[peer.address.to_string()]).unwrap();
    drop(open().complete_pairing(&attempted, &pairing).unwrap());
    (peer, transport)
}
async fn answered(hub: &PairedHub, address: &str) {
    let response = hub
        .connect(address)
        .await
        .unwrap()
        .post("/stored-http", b"{}")
        .await
        .unwrap();
    assert!(response.as_bytes() == b"DYTEST-STORED-HTTP");
}

/// Completed handshakes, refused and known client certificates, and requests.
fn counted(mut peer: peer::Peer) -> [u64; 4] {
    let seen = peer.stop();
    assert_eq!(seen.websocket, 0);
    [seen.connections, seen.rejected, seen.accepted, seen.http]
}

/// Everything a profile does with its one hub, each step on a freshly opened store.
async fn lifecycle(open: &dyn Fn() -> NativeStore) {
    assert!(matches!(open().load_hub(), Err(StoreError::Missing)));
    let (first, second) = (Plan::new(), Plan::new());
    let (old_pin, new_pin) = (first.pin(), second.pin());
    let (old_key, new_key) = (key(&first), key(&second));
    let (old_hub, transport) = paired(open, first);
    let hub = stored(&open());
    let old_address = hub.pairing().addresses()[0].clone();
    for _ in 0..2 {
        answered(&stored(&open()), &old_address).await;
    }

    let new_hub = second.start(transport);
    let new_address = new_hub.address.to_string();
    assert!(matches!(
        hub.connect(&new_address).await,
        Err(DialError::WrongHub)
    ));
    let rotated = open()
        .accept_rotation(&notice(&old_key, &new_key, old_pin))
        .unwrap();
    assert_eq!(rotated.identity().hub_pin(), new_pin);
    answered(&stored(&open()), &new_address).await;
    assert!(matches!(
        stored(&open()).connect(&old_address).await,
        Err(DialError::WrongHub)
    ));

    open().forget_identity().unwrap();
    assert!(matches!(open().load_hub(), Err(StoreError::Missing)));

    // A hub whose key is not the pinned one never sees a completed handshake.
    assert_eq!(counted(old_hub), [2, 0, 2, 2]);
    assert_eq!(counted(new_hub), [1, 0, 1, 1]);
}

#[tokio::test]
async fn a_restarted_profile_reconnects_and_follows_only_its_hubs_signed_successor() {
    let records = TestStore::new();
    lifecycle(&|| records.open(PROFILE).unwrap()).await;
}

#[tokio::test]
async fn a_hub_that_does_not_know_the_client_certificate_answers_nothing() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let plan = Plan::new();
    let attempted = store.prepare_identity(plan.pin()).unwrap();
    let peer = plan.start([0x5a; 32]);
    let pairing = HubPairing::new(DEVICE, 1, &[peer.address.to_string()]).unwrap();
    let hub = store.complete_pairing(&attempted, &pairing).unwrap();
    let connection = hub.connect(&hub.pairing().addresses()[0]).await;
    if let Ok(connection) = connection {
        assert!(matches!(
            connection.post("/stored-http", b"{}").await,
            Err(Error::ConnectionFailed)
        ));
    }
    peer.event("rejected");
    assert_eq!(counted(peer), [1, 1, 0, 0]);
}

#[tokio::test]
async fn an_unreachable_or_invalid_address_is_not_a_wrong_hub() {
    let records = TestStore::new();
    let store = records.open(PROFILE).unwrap();
    let attempted = store.prepare_identity([7; 32]).unwrap();
    let hub = store
        .complete_pairing(&attempted, &HubPairing::new(DEVICE, 1, &[]).unwrap())
        .unwrap();
    let closed: SocketAddr = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    assert_eq!(
        hub.connect(&closed.to_string()).await.unwrap_err(),
        DialError::Unreachable
    );
    for invalid in ["", "127.0.0.1", "0.0.0.0:7443", "https://127.0.0.1:7443"] {
        assert_eq!(
            hub.connect(invalid).await.unwrap_err(),
            DialError::InvalidInput
        );
    }
}

#[cfg(feature = "native-store")]
#[tokio::test]
#[ignore = "explicit isolated native-store wrapper only"]
async fn native_paired_hub_roundtrip() {
    use draftyak_transport::key_store::testing::NativeTestStore;

    let expected = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "secret-service"
    };
    assert!(
        std::env::var("DRAFTYAK_NATIVE_STORE_TEST").as_deref() == Ok(expected),
        "explicit native store selection is required"
    );
    let mut scope = NativeTestStore::new().expect("isolated native store scope");
    lifecycle(&|| scope.open().unwrap()).await;
    scope.cleanup().unwrap();
}
