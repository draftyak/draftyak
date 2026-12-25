use draftyak_protocol::{
    device_api::{self as api, hub_key},
    hash::{jcs_sha256, sha256_hex},
    jcs::canonicalize,
    sign::{base64url_encode, sign, spki_der},
};
use p256::ecdsa::SigningKey;
use serde_json::{Value, json};

const TYP: &str = "hub-key-rotate.v1";
const MAX_SAFE: u64 = 9_007_199_254_740_991;

struct HubKey {
    key: SigningKey,
    spki: String,
    hub: String,
}
fn hub_key(scalar: u8) -> HubKey {
    let key = SigningKey::from_slice(&[scalar; 32]).unwrap();
    let der = spki_der(key.verifying_key());
    HubKey {
        spki: base64url_encode(&der),
        hub: sha256_hex(&der),
        key,
    }
}
fn rotation(from: &HubKey, to: &HubKey, epoch: u64) -> Value {
    let statement = json!({"v":1,"hub":from.hub,"epoch":epoch,"keyUse":"identity",
        "newKey":to.spki,"iat":1});
    json!({"oldKey":from.spki,
        "statement":base64url_encode(canonicalize(&statement).unwrap().as_bytes()),
        "signature":base64url_encode(&sign(&from.key, TYP, &statement).unwrap())})
}
fn context(from: &HubKey, epoch: u64, server: &HubKey) -> Value {
    json!({"hub":from.hub,"epoch":epoch,"server":server.hub})
}
fn with(value: &Value, member: &str, change: Value) -> Value {
    let mut changed = value.clone();
    changed[member] = change;
    changed
}

#[test]
fn a_key_change_names_both_hub_ids_the_epoch_and_the_devices() {
    let subject = json!({"keyUse":"identity","hub":"a".repeat(64),"newHub":"b".repeat(64),
        "epoch":1,"devices":2});
    let reviewed = |subject: &Value| {
        let review = json!({"id":"01JAZ3W3B6Q8M2V0G5T9K4X7RJ","kind":"security.key-rotate",
            "digest":jcs_sha256(subject).unwrap(),"subject":subject,
            "expiresAt":1_760_806_920_000_u64,"remainingMs":120000});
        let valid = api::check_schema("AdminKeyRotateSubject", subject);
        assert_eq!(api::check_schema("OperationReview", &review), valid);
        valid
    };
    for (member, value) in [
        ("epoch", json!(0)),
        ("epoch", json!(3.0)),
        ("epoch", json!(MAX_SAFE)),
        ("devices", json!(1)),
        ("devices", json!(3.0)),
        ("devices", json!(MAX_SAFE)),
    ] {
        assert!(
            reviewed(&with(&subject, member, value.clone())),
            "{member} {value}"
        );
    }
    for (member, value) in [
        ("newHub", json!("a".repeat(64))),
        ("hub", json!("A".repeat(64))),
        ("hub", json!("DYK-AAAA-AAAA-AAAA-AAAA")),
        ("keyUse", json!("statement")),
        ("epoch", json!(-1)),
        ("epoch", json!(1.5)),
        ("epoch", json!(MAX_SAFE + 1)),
        ("epoch", json!("1")),
        ("devices", json!(0)),
        ("devices", json!(1.5)),
        ("devices", json!(MAX_SAFE + 1)),
        ("newKey", json!(hub_key(2).spki)),
        ("pin", json!("123456")),
    ] {
        assert!(
            !reviewed(&with(&subject, member, value.clone())),
            "{member} {value}"
        );
    }
}

#[test]
fn records_lead_from_the_pin_to_the_servers_key_only_complete_and_in_order() {
    let keys: Vec<HubKey> = (1..=6).map(hub_key).collect();
    let records: Vec<Value> = keys
        .windows(2)
        .map(|pair| rotation(&pair[0], &pair[1], 7))
        .collect();
    let (first, last) = (&keys[0], &keys[5]);
    let whole = context(first, 7, last);
    let follows =
        |records: &[Value], context: &Value| hub_key::check_hub_key_chain(records, context);
    assert!(follows(&records, &whole));
    assert!(follows(&records[2..], &context(&keys[2], 7, last)));
    assert!(follows(&records, &with(&whole, "epoch", json!(7.0))));
    for index in 0..records.len() {
        let mut without = records.clone();
        let record = without.remove(index);
        let mut twice = records.clone();
        twice.insert(index, record.clone());
        let mut moved = without.clone();
        moved.insert((index + 1) % records.len(), record);
        for changed in [&without, &twice, &moved] {
            assert!(!follows(changed, &whole), "{index}");
        }
        assert!(!follows(&records[..index], &whole));
        assert!(!follows(&records, &context(first, 7, &keys[index])));
        assert!(!follows(&records, &context(&keys[index + 1], 7, last)));
    }
    // Each answer holds a few records, and the device checks all of them together.
    for (range, more) in [(0..4, true), (4..5, false)] {
        assert!(api::check_route_response(
            "hub-key-rotations",
            &json!({"rotations":records[range],"more":more})
        ));
    }
    assert!(!api::check_route_response(
        "hub-key-rotations",
        &json!({"rotations":records,"more":false})
    ));
    for (member, value) in [
        ("epoch", json!(6)),
        ("epoch", Value::Null),
        ("server", Value::Null),
        ("hub", json!(first.hub.to_uppercase())),
        ("device", json!("01JAZ3W3B6Q8M2V0G5T9K4X7RJ")),
    ] {
        assert!(!follows(&records, &with(&whole, member, value)), "{member}");
    }
    for value in [Value::Null, json!([]), json!("text")] {
        assert!(!follows(&records, &value));
        assert!(!follows(&[value], &whole));
    }
}

#[test]
fn a_change_made_before_a_restore_leads_no_device_of_the_restored_hub_away() {
    let (old, next) = (hub_key(1), hub_key(2));
    let before = [rotation(&old, &next, 1)];
    assert!(hub_key::check_hub_key_chain(
        &before,
        &context(&old, 1, &next)
    ));
    assert!(!hub_key::check_hub_key_chain(
        &before,
        &context(&old, 2, &next)
    ));
}

#[test]
fn a_key_is_never_used_twice() {
    let (a, b, c) = (hub_key(1), hub_key(2), hub_key(3));
    let there = rotation(&a, &b, 1);
    for (records, server) in [
        (vec![rotation(&a, &a, 1)], &a),
        (vec![there.clone(), rotation(&b, &a, 1)], &a),
        (vec![there, rotation(&b, &c, 1), rotation(&c, &b, 1)], &b),
    ] {
        assert!(!hub_key::check_hub_key_chain(
            &records,
            &context(&a, 1, server)
        ));
    }
}

#[test]
fn an_answer_and_a_chain_have_the_limits_of_the_typescript_contract() {
    assert_eq!(hub_key::HUB_KEY_ROTATIONS_PER_ANSWER, 4);
    assert_eq!(hub_key::HUB_KEY_ROTATIONS_MAX, 4_096);
    let route = api::DEVICE_API_ROUTES
        .iter()
        .find(|route| route.id == "hub-key-rotations")
        .unwrap();
    assert_eq!(route.response_bytes, 4_096);
}
