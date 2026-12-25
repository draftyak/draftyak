use draftyak_protocol::hash::jcs_sha256;
use serde_json::{Value, json};

use crate::approval::{
    operation::{
        Asked, Kind, Operation, Refusal,
        tests::{OWNER, asked, subject},
    },
    time::Clock,
};

const OPERATION: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";

fn read(kind: Kind, subject: &Value) -> Result<Operation, Refusal> {
    let review = json!({
        "id": OPERATION, "kind": kind.name(), "digest": jcs_sha256(subject).unwrap(),
        "subject": subject, "expiresAt": 1_792_342_920_000_u64, "remainingMs": 90_000,
    });
    Operation::read(&asked(kind), OPERATION, review.to_string().as_bytes())
}

/// The blocks that the owner sees.
fn shown(kind: Kind, subject: &Value) -> Value {
    let blocks = read(kind, subject).unwrap().blocks(&Clock::new(0, None));
    serde_json::to_value(blocks).unwrap()
}

/// `subject` with some of its members changed.
fn changed(kind: Kind, members: Value) -> Value {
    let mut subject = subject(kind);
    for (name, value) in members.as_object().unwrap() {
        subject[name] = value.clone();
    }
    subject
}

fn fact<'a>(blocks: &'a Value, label: &str) -> Option<&'a Value> {
    let facts = blocks.as_array().unwrap().iter();
    facts
        .filter_map(|block| block["facts"].as_array())
        .flatten()
        .find(|fact| fact["label"] == label)
}

#[test]
fn a_provider_key_is_asked_for_with_every_member_of_its_record() {
    let kind = Kind::ToolSecretSet;
    let blocks = shown(kind, &subject(kind));
    let text = blocks.to_string();
    for member in subject(kind).as_object().unwrap().values() {
        let member = member.as_str().map_or(member.to_string(), str::to_owned);
        assert!(member == "set" || text.contains(&member), "{member}");
    }
    assert_eq!(
        fact(&blocks, "Key so far").unwrap()["value"],
        json!(["None"])
    );
    assert!(text.contains("stores this key, encrypted"));
    assert!(text.contains("Whoever runs that host can use the key."));

    let blocks = shown(kind, &changed(kind, json!({"intent": "replace"})));
    let said = &fact(&blocks, "Key so far").unwrap()["value"];
    assert_eq!(said, &json!(["There is one. The new key takes its place."]));
}

#[test]
fn the_address_of_a_key_is_whole_and_says_what_its_host_hides() {
    let kind = Kind::ToolSecretSet;
    let long = format!("https://api.example.test/{}", "v".repeat(2000));
    for (endpoint, note, displays) in [
        (long.as_str(), None, None),
        (
            "https://192.0.2.7:8443/v1/messages",
            Some("Numeric address"),
            None,
        ),
        (
            "https://[2001:db8::7]/v1/messages",
            Some("Numeric address"),
            None,
        ),
        (
            "https://api.xn--80ak6aa92e.com/v1/messages",
            Some("International name"),
            Some("api.аррӏе.com"),
        ),
    ] {
        let blocks = shown(kind, &changed(kind, json!({"endpoint": endpoint})));
        let address = fact(&blocks, "Address that gets the key").unwrap();
        assert_eq!(address["value"], json!([endpoint]));
        assert_eq!(address["note"].as_str(), note);
        let host = fact(&blocks, "Its host as it displays").map(|host| &host["value"]);
        assert_eq!(host, displays.map(|host| json!([host])).as_ref());
    }
}

#[test]
fn a_record_that_says_more_or_something_else_is_not_shown() {
    let kind = Kind::ToolSecretSet;
    for members in [
        json!({"more": 1}),
        json!({"v": 2}),
        json!({"intent": "remove"}),
        json!({"endpoint": "http://api.example.test/v1/messages"}),
        json!({"endpoint": "https://user@api.example.test/v1/messages"}),
        json!({"endpoint": "https://api.example.test/v1/messages?key=1"}),
        json!({"profile": "responses-plan-v1"}),
        json!({"providerName": "My\u{200b}provider"}),
        json!({"configurationRevision": 0}),
    ] {
        let refused = read(kind, &changed(kind, members.clone()));
        assert_eq!(refused.unwrap_err(), Refusal::Invalid, "{members}");
    }
    let other = changed(kind, json!({"instanceId": OWNER}));
    assert_eq!(read(kind, &other).unwrap_err(), Refusal::Mismatch);
}

#[test]
fn a_change_of_the_pin_names_whose_it_is_and_takes_no_id() {
    let kind = Kind::PinChange;
    let blocks = shown(kind, &subject(kind));
    let version = fact(&blocks, "Version of the PIN so far").unwrap();
    assert_eq!(version["value"], json!(["3"]));
    assert_eq!(fact(&blocks, "Owner ID").unwrap()["value"], json!([OWNER]));
    for members in [
        json!({"more": 1}),
        json!({"scope": "key"}),
        json!({"pinVersion": 0}),
        json!({"newPin": "135790"}),
    ] {
        let refused = read(kind, &changed(kind, members.clone()));
        assert_eq!(refused.unwrap_err(), Refusal::Invalid, "{members}");
    }
    let ids = [OWNER.to_owned()];
    assert_eq!(Asked::new(kind.name(), &ids, None), Err(Refusal::Request));
}

#[test]
fn a_key_is_asked_for_by_one_provider() {
    let provider = OWNER.to_owned();
    let ask = |ids: &[String], preset| Asked::new("tool.secret-set", ids, preset);
    assert!(ask(std::slice::from_ref(&provider), None).is_ok());
    for ids in [
        vec![],
        vec![provider.clone(), provider.clone()],
        vec![String::new()],
    ] {
        assert_eq!(ask(&ids, None), Err(Refusal::Request));
    }
    assert_eq!(ask(&[provider], Some("desktop")), Err(Refusal::Request));
}
