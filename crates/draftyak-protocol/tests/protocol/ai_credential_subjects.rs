use draftyak_protocol::{
    device_api::{
        self as api, admin,
        ai_credential::{AiConnectSubject, AiCredentialFlow, AiDisconnectSubject},
    },
    hash::jcs_sha256,
    jcs::canonicalize,
    statements::admin::ADMIN_KINDS,
};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

const INSTANCE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RN";
const OTHER_ID: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RF";
const KINDS: [&str; 2] = ["ai.credential-connect", "ai.credential-disconnect"];

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../spec/vectors/device-api/ai-credential.json");
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

// The typed subject's own JSON, when the value passes its strict check.
fn typed(schema: &str, value: &Value) -> Option<Value> {
    match schema {
        "AdminAiConnectSubject" => AiConnectSubject::from_value(value).map(|s| s.to_value()),
        "AdminAiDisconnectSubject" => AiDisconnectSubject::from_value(value).map(|s| s.to_value()),
        other => panic!("not an ai credential subject: {other}"),
    }
}

#[test]
fn every_recorded_subject_matches_its_canonical_json_hash_and_schema() {
    let vectors = vectors();
    let subjects = vectors["subjects"].as_array().unwrap();
    assert_eq!(subjects.len(), 6);
    for entry in subjects {
        let value = &entry["value"];
        assert_eq!(
            json!(canonicalize(value).unwrap()),
            entry["jcs"],
            "{}",
            entry["id"]
        );
        assert_eq!(
            json!(jcs_sha256(value).unwrap()),
            entry["sha256"],
            "{}",
            entry["id"]
        );
        assert!(
            api::check_schema(entry["schema"].as_str().unwrap(), value),
            "{}",
            entry["id"]
        );
    }
}

#[test]
fn typed_subjects_read_the_checked_members_and_write_them_back() {
    let vectors = vectors();
    for entry in vectors["subjects"].as_array().unwrap() {
        let value = &entry["value"];
        if entry["schema"] == "AdminAiConnectSubject" {
            let subject = AiConnectSubject::from_value(value).unwrap();
            assert_eq!(json!(subject.instance), value["instance"]);
            assert_eq!(json!(subject.name), value["name"]);
            let flow = if value["flow"] == "hub" {
                AiCredentialFlow::Hub
            } else {
                AiCredentialFlow::Transfer
            };
            assert_eq!(subject.flow, flow);
            assert_eq!(json!(subject.enable_plan), value["enablePlan"]);
            assert_eq!(json!(subject.account), value["account"]);
            assert_eq!(subject.to_value(), *value, "{}", entry["id"]);
        } else {
            let subject = AiDisconnectSubject::from_value(value).unwrap();
            assert_eq!(json!(subject.instance), value["instance"]);
            assert_eq!(json!(subject.name), value["name"]);
            assert_eq!(json!(subject.account), value["account"]);
            assert_eq!(subject.to_value(), *value, "{}", entry["id"]);
        }
    }
}

#[test]
fn typed_parsing_takes_exactly_the_subjects_the_schema_vectors_accept() {
    let vectors = vectors();
    let (mut accepted, mut refused) = (0, 0);
    for case in vectors["cases"].as_array().unwrap() {
        let schema = case["schema"].as_str().unwrap_or("");
        if case["action"] != "schema" || !schema.starts_with("AdminAi") {
            continue;
        }
        let parsed = typed(schema, &case["value"]);
        assert_eq!(parsed.is_some(), case["valid"] == true, "{}", case["id"]);
        match parsed {
            Some(written) => {
                assert_eq!(written, case["value"], "{}", case["id"]);
                accepted += 1;
            }
            None => refused += 1,
        }
    }
    assert!(
        accepted >= 13 && refused >= 50,
        "{accepted} accepted, {refused} refused"
    );
}

#[test]
fn debug_never_shows_the_account_address() {
    let vectors = vectors();
    for entry in vectors["subjects"].as_array().unwrap() {
        let value = &entry["value"];
        let shown = if entry["schema"] == "AdminAiConnectSubject" {
            format!("{:?}", AiConnectSubject::from_value(value).unwrap())
        } else {
            format!("{:?}", AiDisconnectSubject::from_value(value).unwrap())
        };
        assert!(!shown.contains('@'), "{}: {shown}", entry["id"]);
        assert_eq!(
            shown.contains("[redacted]"),
            value["account"].is_string(),
            "{}",
            entry["id"]
        );
        assert!(shown.contains(value["instance"].as_str().unwrap()));
    }
}

#[test]
fn an_operation_request_names_exactly_the_instance() {
    for kind in KINDS {
        let request = |ids: Value| json!({ "kind": kind, "ids": ids });
        assert!(
            api::check_schema("OperationRequest", &request(json!([INSTANCE]))),
            "{kind}"
        );
        for ids in [
            json!([]),
            json!([INSTANCE, OTHER_ID]),
            json!([INSTANCE.to_lowercase()]),
        ] {
            assert!(
                !api::check_schema("OperationRequest", &request(ids.clone())),
                "{kind} {ids}"
            );
        }
    }
}

#[test]
fn review_kinds_hold_both_ai_kinds_after_data_backup_in_admin_kinds_order() {
    let at = admin::ADMIN_REVIEW_KINDS
        .iter()
        .position(|kind| *kind == "data.backup")
        .unwrap();
    assert_eq!(&admin::ADMIN_REVIEW_KINDS[at + 1..], KINDS);
    let ordered: Vec<&str> = ADMIN_KINDS
        .iter()
        .copied()
        .filter(|kind| admin::ADMIN_REVIEW_KINDS.contains(kind))
        .collect();
    assert_eq!(ordered, admin::ADMIN_REVIEW_KINDS);
}
