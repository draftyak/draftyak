use draftyak_protocol::slack_connect as slack;
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

type ByValue = fn(&str, &Value) -> bool;
type ByBytes = fn(&str, &[u8]) -> bool;

fn directory() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors/slack-connect")
}

fn document(name: &str) -> Value {
    serde_json::from_slice(&fs::read(directory().join(name)).unwrap()).unwrap()
}

fn received(case: &Value) -> Option<Vec<u8>> {
    if let Some(hex) = case["receivedHex"].as_str() {
        return (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok())
            .collect();
    }
    let length = usize::try_from(case.get("padToBytes")?.as_u64()?).ok()?;
    let mut bytes = serde_json::to_vec(&case["value"]).unwrap();
    assert!(length >= bytes.len(), "padding cannot truncate a value");
    bytes.resize(length, b' ');
    Some(bytes)
}

fn run(case: &Value) -> bool {
    let route = case["route"].as_str().unwrap();
    let (by_value, by_bytes): (ByValue, ByBytes) = match case["action"].as_str().unwrap() {
        "access" => return slack::route_allows(route, &case["peer"]),
        "cap" => {
            let length = usize::try_from(case["length"].as_u64().unwrap()).unwrap();
            return slack::check_route_length(route, case["direction"].as_str().unwrap(), length);
        }
        "request" => (slack::check_route_request, slack::check_route_request_bytes),
        "response" => (
            slack::check_route_response,
            slack::check_route_response_bytes,
        ),
        other => panic!("unhandled action {other}"),
    };
    if case.get("receivedHex").is_some() || case.get("padToBytes").is_some() {
        return by_bytes(route, &received(case).expect("received bytes"));
    }
    let valid = by_value(route, &case["value"]);
    let json = serde_json::to_vec(&case["value"]).unwrap();
    assert_eq!(
        by_bytes(route, &json),
        valid,
        "{} as received JSON",
        case["id"]
    );
    valid
}

#[test]
fn all_shared_slack_connect_vectors() {
    let mut names: Vec<_> = fs::read_dir(directory())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, ["cases.json", "routes.json"]);
    let routes = document("routes.json");
    assert_eq!(
        slack::catalogue(),
        json!({ "routes": routes["routes"] }),
        "the route table must equal routes.json"
    );
    let mut count = 0;
    for name in names {
        let file = document(&name);
        assert_eq!(file["format"], "draftyak.vectors.slack-connect.v1");
        for case in file["cases"].as_array().unwrap() {
            assert_eq!(
                run(case),
                case["valid"].as_bool().unwrap(),
                "{name}: {}",
                case["id"]
            );
            count += 1;
        }
    }
    assert!(count > 150);
}

// Every request value the typed builder can express: exactly the three members, all strings.
#[test]
fn the_typed_request_accepts_exactly_the_valid_values() {
    let cases = document("cases.json")["cases"].clone();
    let mut built = 0;
    for case in cases.as_array().unwrap() {
        if case["action"] != "request" || case.get("padToBytes").is_some() {
            continue;
        }
        let Some(value) = case.get("value").filter(|value| value.is_object()) else {
            continue;
        };
        let member = |name: &str| value.get(name).and_then(Value::as_str);
        let (Some(flow), Some(user), Some(app), Some(3)) = (
            member("flowId"),
            member("userToken"),
            member("appToken"),
            value.as_object().map(serde_json::Map::len),
        ) else {
            continue;
        };
        let body = slack::SlackFlowTokensRequest::new(flow, user, app)
            .and_then(|request| request.to_json());
        assert_eq!(body.is_ok(), case["valid"] == true, "{}", case["id"]);
        if let Ok(bytes) = body {
            let canonical = draftyak_protocol::jcs::canonicalize(value).unwrap();
            assert_eq!(bytes, canonical.into_bytes(), "{}", case["id"]);
        }
        built += 1;
    }
    assert!(
        built > 60,
        "only {built} request cases reached the typed request"
    );
}
