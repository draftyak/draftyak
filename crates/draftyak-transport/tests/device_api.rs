//! Device requests and the event stream against a synthetic hub on real pinned connections.

#[path = "support/device-hub-peer.rs"]
mod hub;
#[path = "support/watched_memory.rs"]
mod watched_memory;

use std::time::{Duration, Instant};

use draftyak_protocol::{
    device_api::{DEVICE_API_ERRORS, DEVICE_API_ROUTES},
    hub_runtime::HUB_RUNTIME_ROUTES,
    sign::base64url_encode,
    slack_connect::SLACK_CONNECT_ROUTES,
};
use draftyak_transport::{
    device_events::{DeviceEvent, DeviceEvents, EventsError, ResetReason},
    device_request::{
        DeviceRead, DeviceRequest, DeviceStatus, ExchangeError, MAX_READ_BYTES, PRODUCT_ROUTES,
        ParameterForm, ProductRoute,
    },
    tls::{Identity, PinnedConnection},
};
use hub::{Hub, HubKey, Seen};
use serde_json::{Value, json};
use watched_memory::left_behind;

const DEVICE_VECTORS: &str = include_str!("../../../spec/vectors/device-api/cases.json");
const RUNTIME_VECTORS: &str = include_str!("../../../spec/vectors/hub-runtime/routes.json");
/// Written by the hub's own test of its route list.
const HUB_ROUTES: &str = include_str!("fixtures/device-routes.json");
/// Routes in the same form that the hub gets next. Its own list knows them by name at most.
/// A row goes from here as soon as the hub serves it.
const AWAITED_ROUTES: &str = include_str!("fixtures/device-routes-awaited.json");
const ITEM: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
/// The values in the targets of [`HUB_ROUTES`].
const RECORD: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const OLDER: &str = "1700000000000.01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const REVISION: &str = "7";

struct Client {
    identity: Identity,
    pin: [u8; 32],
}
impl Client {
    fn new(key: &HubKey) -> Self {
        Self {
            identity: Identity::generate().unwrap(),
            pin: key.pin(),
        }
    }
    async fn connect(&self, hub: &Hub) -> PinnedConnection {
        PinnedConnection::connect(hub.address.parse().unwrap(), &self.identity, self.pin)
            .await
            .unwrap()
    }
}
/// A new hub that plays `script` for one new client.
fn started(script: Value) -> (Hub, Client) {
    let key = HubKey::new();
    let client = Client::new(&key);
    (key.serve(client.identity.spki_hash(), script), client)
}
/// The shared cases of both catalogues, without the runtime ones about routes it does not have.
fn vectors() -> Vec<Value> {
    let cases = |text: &str| {
        let document: Value = serde_json::from_str(text).unwrap();
        document["cases"].as_array().unwrap().clone()
    };
    let mut vectors = cases(DEVICE_VECTORS);
    vectors.extend(cases(RUNTIME_VECTORS).into_iter().filter(|case| {
        HUB_RUNTIME_ROUTES
            .iter()
            .any(|route| case["route"] == route.id)
    }));
    vectors
}
/// The bytes a vector case stands for: exact bytes, or its value with legal trailing space.
fn received(case: &Value) -> Option<Vec<u8>> {
    if let Some(hex) = case["receivedHex"].as_str() {
        return Some(
            (0..hex.len())
                .step_by(2)
                .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                .collect(),
        );
    }
    let mut bytes = serde_json::to_vec(case.get("value")?).unwrap();
    if let Some(length) = case["padToBytes"].as_u64() {
        bytes.resize(usize::try_from(length).unwrap(), b' ');
    }
    Some(bytes)
}
/// An item for a route whose path names one.
fn item_of(route: &str) -> Option<&'static str> {
    let known = DEVICE_API_ROUTES.iter().find(|known| known.id == route);
    known
        .is_some_and(|known| known.path.contains("<id>"))
        .then_some(ITEM)
}
fn status_request() -> DeviceRequest {
    DeviceRequest::new("status", None, None).unwrap()
}
fn status_body() -> Vec<u8> {
    br#"{"capabilities":["read","approve"],"confirmed":true,"deviceId":"01JAZ3W3B6Q8M2V0G5T9K4X7RH","epoch":4,"testUpstreams":false}"#.to_vec()
}

#[tokio::test]
async fn every_catalogued_route_carries_its_own_requests_and_answers_to_the_byte_limit() {
    let vectors = vectors();
    let mut exchanges = Vec::new();
    let routes = DEVICE_API_ROUTES
        .iter()
        .map(|route| (route.id, route.method, route.path))
        .chain(
            HUB_RUNTIME_ROUTES
                .iter()
                .map(|route| (route.id, route.method, route.path)),
        )
        .filter(|(id, _, _)| *id != "events");
    for (route, method, path) in routes {
        let of = |action: &str| -> Vec<Option<Vec<u8>>> {
            vectors
                .iter()
                .filter(|case| {
                    case["action"] == action && case["route"] == route && case["valid"] == true
                })
                .map(received)
                .collect()
        };
        let (requests, answers) = (of("request"), of("response"));
        if route == "consent" {
            assert!(requests.is_empty(), "the contract admits a consent now");
            continue;
        }
        assert!(!requests.is_empty() && !answers.is_empty(), "{route}");
        for at in 0..requests.len().max(answers.len()) {
            let request = requests[at % requests.len()].clone();
            let answer = answers[at % answers.len()].clone().unwrap();
            exchanges.push((route, method, path, request, answer));
        }
    }
    let script: Vec<Value> = exchanges
        .iter()
        .map(|(.., answer)| json!({ "body": base64url_encode(answer) }))
        .collect();
    let expected = u64::try_from(script.len()).unwrap();
    let (hub, client) = started(json!(script));
    for (route, method, path, body, answer) in &exchanges {
        let item: Value = serde_json::from_slice(answer).unwrap();
        let id = path.contains("<id>").then(|| item["id"].as_str().unwrap());
        let request = DeviceRequest::new(route, id, body.as_deref()).unwrap();
        assert_eq!(request.route(), *route);
        let mut received = request.send(client.connect(&hub).await).await.unwrap();
        assert!(received.body() == answer, "{route} changed the answer");
        assert_eq!(
            received.take_connection().is_some(),
            *route == "pairing-window"
        );
        let seen = hub.event("request");
        assert_eq!(seen["method"], *method, "{route}");
        assert_eq!(
            seen["path"],
            path.replace("<id>", id.unwrap_or("")),
            "{route}"
        );
        let type_ = body.as_ref().map(|_| "application/json");
        assert_eq!(seen["type"], json!(type_), "{route}");
        assert!(
            seen["body"].as_str().unwrap().as_bytes() == body.as_deref().unwrap_or(b""),
            "{route} changed the request"
        );
    }
    assert_eq!(
        hub.stop(),
        Seen {
            accepted: expected,
            rejected: 0,
            requests: expected,
            unexpected: 0
        }
    );
}

#[test]
fn requests_outside_the_contract_are_refused_before_any_connection() {
    let pause = br#"{"paused":true}"#;
    for (route, id, body) in [
        ("events", None, Some(br#"{"after":null}"#.as_slice())),
        ("unknown", None, None),
        ("/device/v1/status", None, None),
        ("status", Some(ITEM), None),
        ("status", None, Some(b"{}".as_slice())),
        ("scheduling", None, Some(b"{}".as_slice())),
        ("send-review", None, None),
        ("send-review", Some(""), None),
        ("send-review", Some("../status"), None),
        ("send-review", Some("01jaz3w3b6q8m2v0g5t9k4x7rc"), None),
        ("sync-pause", None, None),
        ("sync-pause", None, Some(br#"{"paused":1}"#.as_slice())),
        (
            "sync-pause",
            None,
            Some(br#"{"paused":true,"paused":true}"#.as_slice()),
        ),
        ("sync-pause", Some(ITEM), Some(pause.as_slice())),
        ("tokens", None, None),
        (
            "tokens",
            Some(ITEM),
            Some(slack_tokens("xoxp-DYTEST").as_bytes()),
        ),
        ("tokens", None, Some(slack_tokens("xoxb-DYTEST").as_bytes())),
    ] {
        assert_eq!(
            DeviceRequest::new(route, id, body).unwrap_err(),
            ExchangeError::InvalidRequest,
            "{route} {id:?}"
        );
    }
    for case in vectors() {
        if case["action"] == "request" && case["valid"] == false && case["route"] != "events" {
            let route = case["route"].as_str().unwrap();
            assert!(
                DeviceRequest::new(route, item_of(route), received(&case).as_deref()).is_err(),
                "{}",
                case["id"]
            );
        }
    }
    let request = DeviceRequest::new("sync-pause", None, Some(pause)).unwrap();
    assert_eq!(
        format!("{request:?}"),
        "DeviceRequest { route: \"sync-pause\", .. }"
    );
}

#[tokio::test]
async fn the_hubs_refusals_keep_their_codes_and_nothing_else_passes_for_one() {
    let vectors = vectors();
    let cases: Vec<_> = vectors
        .iter()
        .filter(|case| case["action"] == "error")
        .map(|case| {
            let body = received(case).unwrap();
            let code = (case["valid"] == true).then(|| {
                let value: Value = serde_json::from_slice(&body).unwrap();
                value["code"].as_str().unwrap().to_owned()
            });
            (
                case["id"].as_str().unwrap().to_owned(),
                u16::try_from(case["status"].as_u64().unwrap()).unwrap(),
                body,
                code,
            )
        })
        .chain([
            (
                "a pairing refusal".to_owned(),
                403,
                br#"{"code":"PAIR_WINDOW_CLOSED"}"#.to_vec(),
                Some("PAIR_WINDOW_CLOSED".to_owned()),
            ),
            (
                "a pairing refusal with another status".to_owned(),
                409,
                br#"{"code":"PAIR_WINDOW_CLOSED"}"#.to_vec(),
                None,
            ),
        ])
        .collect();
    assert!(cases.len() > DEVICE_API_ERRORS.len() * 3);
    let script: Vec<Value> = cases
        .iter()
        .map(|(_, status, body, _)| json!({ "status": status, "body": base64url_encode(body) }))
        .collect();
    let (hub, client) = started(json!(script));
    for (name, status, _, code) in &cases {
        let error = status_request()
            .send(client.connect(&hub).await)
            .await
            .unwrap_err();
        match (code, error) {
            (Some(code), ExchangeError::Refused(refusal)) => {
                assert_eq!((refusal.code(), refusal.status()), (code.as_str(), *status));
                assert_eq!(error.code(), code);
            }
            (None, ExchangeError::InvalidAnswer) => {}
            _ => panic!("{name}: {error:?}"),
        }
    }
    assert_eq!(hub.stop().unexpected, 0);
}

#[tokio::test]
async fn an_answer_outside_the_contract_never_reaches_the_caller() {
    let vectors = vectors();
    let status = String::from_utf8(status_body()).unwrap();
    let raw = |text: String| json!({ "raw": base64url_encode(text.as_bytes()) });
    let mut cases: Vec<(String, DeviceRequest, Value, ExchangeError)> = vectors
        .iter()
        .filter(|case| {
            case["action"] == "response" && case["valid"] == false && case["route"] != "events"
        })
        .filter_map(|case| {
            let route = case["route"].as_str().unwrap();
            let body = received(case).unwrap();
            let request = received(vectors.iter().find(|other| {
                other["action"] == "request" && other["route"] == route && other["valid"] == true
            })?);
            Some((
                case["id"].as_str().unwrap().to_owned(),
                DeviceRequest::new(route, item_of(route), request.as_deref()).unwrap(),
                json!({ "body": base64url_encode(&body) }),
                ExchangeError::InvalidAnswer,
            ))
        })
        .collect();
    let review = vectors
        .iter()
        .find(|case| case["id"] == "response-send-review-base")
        .and_then(received)
        .unwrap();
    cases.push((
        "a review of another item".to_owned(),
        DeviceRequest::new("send-review", Some("01JAZ3W3B6Q8M2V0G5T9K4X7RD"), None).unwrap(),
        json!({ "body": base64url_encode(&review) }),
        ExchangeError::InvalidAnswer,
    ));
    for (name, script, error) in [
        (
            "a redirect",
            json!({ "status": 302, "headers": ["location: /device/v1/status"] }),
            ExchangeError::InvalidAnswer,
        ),
        (
            "a created status",
            json!({ "status": 201, "body": base64url_encode(status.as_bytes()) }),
            ExchangeError::InvalidAnswer,
        ),
        (
            "too many headers",
            json!({ "body": base64url_encode(status.as_bytes()),
                "headers": (0..40).map(|n| format!("x-{n}: 1")).collect::<Vec<_>>() }),
            ExchangeError::InvalidAnswer,
        ),
        (
            "an oversized head",
            json!({ "body": base64url_encode(status.as_bytes()),
                "headers": [format!("x-long: {}", "a".repeat(20_000))] }),
            ExchangeError::InvalidAnswer,
        ),
        (
            "something other than HTTP",
            raw("SSH-2.0-synthetic\r\n\r\n".to_owned()),
            ExchangeError::InvalidAnswer,
        ),
        (
            "a protocol switch",
            raw(
                "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n"
                    .to_owned(),
            ),
            ExchangeError::InvalidAnswer,
        ),
        (
            "an endless body",
            raw(format!(
                "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n800\r\n{}\r\n0\r\n\r\n",
                " ".repeat(2048)
            )),
            ExchangeError::InvalidAnswer,
        ),
        (
            "a body cut short",
            raw(format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n{status}",
                status.len() + 1
            )),
            ExchangeError::Unanswered,
        ),
        (
            "an empty answer",
            raw(String::new()),
            ExchangeError::Unanswered,
        ),
    ] {
        cases.push((name.to_owned(), status_request(), script, error));
    }
    let script: Vec<&Value> = cases.iter().map(|(_, _, step, _)| step).collect();
    let (hub, client) = started(json!(script));
    for (name, request, _, expected) in &cases {
        let error = request
            .send(client.connect(&hub).await)
            .await
            .expect_err(name);
        assert_eq!(error, *expected, "{name}");
    }
    assert_eq!(
        hub.stop().unexpected,
        0,
        "an answer was followed or repeated"
    );
}

#[tokio::test]
async fn a_lost_or_silent_answer_is_reported_as_possibly_done_and_never_repeated() {
    let (hub, client) = started(json!([{ "drop": true }, { "silent": true }]));
    let request = DeviceRequest::new("sync-pause", None, Some(br#"{"paused":true}"#)).unwrap();
    assert_eq!(
        request.send(client.connect(&hub).await).await.unwrap_err(),
        ExchangeError::Unanswered
    );
    let started = Instant::now();
    assert_eq!(
        request.send(client.connect(&hub).await).await.unwrap_err(),
        ExchangeError::TimedOut
    );
    assert!((14..20).contains(&started.elapsed().as_secs()));
    hub.event("closed");
    hub.event("closed");
    assert_eq!(
        hub.stop(),
        Seen {
            accepted: 2,
            rejected: 0,
            requests: 2,
            unexpected: 0
        }
    );
}

fn slack_tokens(user: &str) -> String {
    json!({ "flowId": ITEM, "userToken": user, "appToken": "xapp-DYTEST" }).to_string()
}

/// The hub may ask Slack for 25 seconds before it answers.
#[tokio::test]
async fn an_answer_about_slacks_tokens_may_take_longer_than_any_other() {
    let view = json!({ "id": ITEM, "phase": "review" }).to_string();
    let (hub, client) = started(json!([{ "text": view, "after": 26_000 }]));
    let tokens = slack_tokens("xoxp-DYTEST");
    let request = DeviceRequest::new("tokens", None, Some(tokens.as_bytes())).unwrap();
    assert_eq!(
        format!("{request:?}"),
        "DeviceRequest { route: \"tokens\", .. }"
    );
    let answer = request.send(client.connect(&hub).await).await.unwrap();
    assert_eq!(answer.body(), view.as_bytes());
    let seen = hub.event("request");
    assert_eq!(
        (&seen["method"], &seen["path"], &seen["body"]),
        (
            &json!("POST"),
            &json!("/device/v1/accounts/slack/flow/tokens"),
            &json!(tokens)
        )
    );
    assert_eq!(hub.stop().requests, 1);
}

#[tokio::test]
async fn a_client_certificate_the_hub_does_not_know_gets_no_answer() {
    let key = HubKey::new();
    let hub = key.serve([0x5a; 32], json!([]));
    let client = Client::new(&key);
    let connection =
        PinnedConnection::connect(hub.address.parse().unwrap(), &client.identity, client.pin).await;
    if let Ok(connection) = connection {
        assert_eq!(
            status_request().send(connection).await.unwrap_err(),
            ExchangeError::Unanswered
        );
    }
    hub.event("rejected");
    assert_eq!(
        hub.stop(),
        Seen {
            accepted: 0,
            rejected: 1,
            requests: 0,
            unexpected: 0
        }
    );
}

#[tokio::test]
async fn a_sent_body_leaves_no_pin_in_memory() {
    const PIN: &[u8] = b"918273";
    const BODY: &[u8] = br#"{"pin":"918273","role":"device"}"#;
    let plain = left_behind(PIN, async { drop(BODY.to_vec()) }).await;
    assert_eq!(plain, 1, "a plain copy is seen");

    let (hub, client) = started(json!([{ "keep": true,
        "body": base64url_encode(br#"{"pairingCode":"draftyak-pair:v1:synthetic"}"#) }]));
    let connection = client.connect(&hub).await;
    // Not watched: checking a new request against the contract makes one copy of the PIN itself.
    let request = DeviceRequest::new("pairing-window", None, Some(BODY)).unwrap();
    let sent = left_behind(PIN, async {
        let answer = request.send(connection).await.unwrap();
        drop((answer, request));
    })
    .await;
    assert_eq!(sent, 0);
    let seen = hub.event("request");
    assert_eq!(seen["body"].as_str().unwrap().as_bytes(), BODY);
}

#[tokio::test]
async fn an_open_pairing_window_lasts_as_long_as_its_answer() {
    let window = json!({ "keep": true,
        "body": base64url_encode(br#"{"pairingCode":"draftyak-pair:v1:synthetic"}"#) });
    let (mut hub, client) = started(json!([window, window]));
    let request = DeviceRequest::new(
        "pairing-window",
        None,
        Some(br#"{"pin":"123456","role":"device"}"#),
    )
    .unwrap();

    let mut answer = request.send(client.connect(&hub).await).await.unwrap();
    assert_eq!(format!("{answer:?}"), "DeviceAnswer([redacted])");
    let mut window = answer.take_connection().unwrap();
    assert!(answer.take_connection().is_none());
    drop(answer);
    assert!(
        tokio::time::timeout(Duration::from_millis(300), window.closed())
            .await
            .is_err(),
        "the window's connection ended by itself"
    );
    window.end().await;
    hub.event("closed");

    let mut answer = request.send(client.connect(&hub).await).await.unwrap();
    let mut window = answer.take_connection().unwrap();
    hub.drop_connections();
    for _ in 0..2 {
        tokio::time::timeout(Duration::from_secs(5), window.closed())
            .await
            .expect("the owner learns that the hub ended the window");
    }
}

#[tokio::test]
async fn a_status_answer_is_read_as_typed_facts() {
    let (hub, client) = started(json!([
        { "body": base64url_encode(&status_body()) },
        { "body": base64url_encode(br#"{"paused":true}"#) },
    ]));
    let answer = status_request()
        .send(client.connect(&hub).await)
        .await
        .unwrap();
    let status = DeviceStatus::read(&answer).unwrap();
    assert_eq!(status.device_id, "01JAZ3W3B6Q8M2V0G5T9K4X7RH");
    assert_eq!((status.epoch, status.confirmed), (4, true));
    assert_eq!(status.capabilities.len(), 2);
    let pause = DeviceRequest::new("sync-pause", None, Some(br#"{"paused":true}"#))
        .unwrap()
        .send(client.connect(&hub).await)
        .await
        .unwrap();
    assert_eq!(DeviceStatus::read(&pause), None);
}

const READ: &str = "/device/v1/synthetic/01JAZ3W3B6Q8M2V0G5T9K4X7RC/page";

#[tokio::test]
async fn a_raw_read_gives_the_hubs_answer_as_it_came() {
    let refusal = |code: &str| format!(r#"{{"code":"{code}"}}"#).into_bytes();
    let answers = [
        (200, br#"{ "page" : 1 }"#.to_vec()),
        (200, b"\x00\xffnot JSON".to_vec()),
        (200, Vec::new()),
        (200, vec![b'a'; MAX_READ_BYTES]),
        (404, refusal("NOT_FOUND")),
        (409, refusal("NOT_IN_THE_CATALOGUE")),
        (503, refusal("UNAVAILABLE")),
        (503, vec![b'b'; 1024]),
    ];
    let script: Vec<Value> = answers
        .iter()
        .map(|(status, body)| json!({ "status": status, "body": base64url_encode(body) }))
        .collect();
    let (hub, client) = started(json!(script));
    let read = DeviceRead::new(READ, MAX_READ_BYTES).unwrap();
    for (status, body) in &answers {
        let answer = read.send(client.connect(&hub).await).await.unwrap();
        assert_eq!(answer.status, *status);
        assert!(*answer.body == *body, "a {status} answer changed");
        let seen = hub.event("request");
        assert_eq!(seen["method"], "GET");
        assert_eq!(seen["path"], READ);
        assert_eq!((&seen["type"], &seen["body"]), (&Value::Null, &json!("")));
        let shown = format!("{answer:?} {read:?}");
        assert_eq!(
            shown,
            format!("RawAnswer {{ status: {status}, .. }} DeviceRead {{ limit: 16384, .. }}")
        );
    }
    let requests = u64::try_from(answers.len()).unwrap();
    assert_eq!(
        hub.stop(),
        Seen {
            accepted: requests,
            rejected: 0,
            requests,
            unexpected: 0
        }
    );
}

#[tokio::test]
async fn a_raw_read_refuses_long_answers_redirects_and_broken_ones() {
    let answer = |status: u16, length: usize| {
        let body = base64url_encode(&vec![b'a'; length]);
        json!({ "status": status, "body": body })
    };
    let raw = |text: &str| json!({ "raw": base64url_encode(text.as_bytes()) });
    let moved = |status: u16| {
        let location = "location: /device/v1/status";
        json!({ "status": status, "headers": [location] })
    };
    let chunked = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n";
    let switch = "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n";
    let cut = "HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\n0123456789";
    let invalid = Some(ExchangeError::InvalidAnswer);
    let unanswered = Some(ExchangeError::Unanswered);
    let most = MAX_READ_BYTES;
    let cases = [
        ("at its limit", 10, answer(200, 10), None),
        ("over its limit", 10, answer(200, 11), invalid),
        ("over every limit", most, answer(200, most + 1), invalid),
        (
            "an endless body",
            10,
            raw(&format!("{chunked}b\r\n0123456789a\r\n0\r\n\r\n")),
            invalid,
        ),
        ("a refusal at its limit", 10, answer(404, 10), None),
        ("a refusal over its limit", 10, answer(404, 11), invalid),
        ("a refusal over 1 KiB", most, answer(503, 1025), invalid),
        ("a moved page", most, moved(301), invalid),
        ("a redirect", most, moved(302), invalid),
        (
            "a redirect that keeps the method",
            most,
            moved(307),
            invalid,
        ),
        ("a protocol switch", most, raw(switch), invalid),
        ("an unknown status", most, answer(600, 1), invalid),
        (
            "something else",
            most,
            raw("SSH-2.0-synthetic\r\n\r\n"),
            invalid,
        ),
        ("a body cut short", most, raw(cut), unanswered),
        ("no answer", most, json!({ "drop": true }), unanswered),
    ];
    let script: Vec<&Value> = cases.iter().map(|(_, _, step, _)| step).collect();
    let (hub, client) = started(json!(script));
    for (name, limit, _, expected) in &cases {
        let read = DeviceRead::new(READ, *limit).unwrap();
        let answer = read.send(client.connect(&hub).await).await;
        assert_eq!(answer.err(), *expected, "{name}");
    }
    assert_eq!(
        hub.stop().unexpected,
        0,
        "an answer was followed or repeated"
    );
}

#[test]
fn a_raw_read_takes_only_a_plain_path_below_the_device_api() {
    let refused = |path: &str, limit: usize| {
        assert_eq!(
            DeviceRead::new(path, limit).unwrap_err(),
            ExchangeError::InvalidRequest,
            "{path:?} {limit}"
        );
    };
    let longest = format!("/device/v1/{}", "a".repeat(245));
    for path in [READ, "/device/v1/a", "/device/v1/a-b/c_D/9", &longest] {
        assert!(DeviceRead::new(path, 0).is_ok(), "{path}");
        assert!(DeviceRead::new(path, MAX_READ_BYTES).is_ok(), "{path}");
        refused(path, MAX_READ_BYTES + 1);
    }
    refused(&format!("{longest}a"), 1);
    for path in [
        "",
        "/",
        "/api/v1/settings",
        "/device/v1",
        "/device/v1/",
        "/device/v2/a",
        "/Device/v1/a",
        "device/v1/a",
        "//device/v1/a",
        " /device/v1/a",
        "/host/v1/../../device/v1/a",
        "https://hub.example/device/v1/a",
        "/device/v1//a",
        "/device/v1/a/",
        "/device/v1/a//b",
        "/device/v1/.",
        "/device/v1/..",
        "/device/v1/../../api/v1/settings",
        "/device/v1/a/../b",
        "/device/v1/%2e%2e/a",
        "/device/v1/a%2Fb",
        "/device/v1/a\\b",
        "/device/v1/a?b=c",
        "/device/v1/a?",
        "/device/v1/a#b",
        "/device/v1/a;b",
        "/device/v1/a:b",
        "/device/v1/a b",
        "/device/v1/a HTTP/1.1\r\nx: y",
        "/device/v1/a\n",
        "/device/v1/a\0",
        "/device/v1/<id>",
        "/device/v1/caf\u{e9}",
    ] {
        refused(path, 1);
    }
}

const READY: &str = r#"{"cursor":"one","type":"ready"}"#;
const EVENT: &str = r#"{"cursor":"two","ids":["01JAZ3W3B6Q8M2V0G5T9K4X7RC"],"kind":"outbox.changed","type":"event"}"#;

#[tokio::test]
async fn events_arrive_in_order_until_the_hub_resets_or_closes_the_stream() {
    let resets: Vec<Value> = ["cursor_expired", "epoch_changed", "resync_required"]
        .iter()
        .map(|reason| json!({ "frames": [json!({"reason": reason, "type": "reset"}).to_string()], "then": "close" }))
        .collect();
    let mut script = vec![
        json!({ "frames": [READY, EVENT, EVENT, r#"{"reason":"epoch_changed","type":"reset"}"#] }),
        json!({ "frames": [READY], "then": "close" }),
    ];
    script.extend(resets);
    let (hub, client) = started(json!(script));

    let mut events = DeviceEvents::open(client.connect(&hub).await, None)
        .await
        .unwrap();
    assert_eq!(hub.event("stream")["request"], r#"{"after":null}"#);
    assert_eq!(format!("{events:?}"), "DeviceEvents([redacted])");
    let ready = events.next().await.unwrap().unwrap();
    assert!(matches!(&ready, DeviceEvent::Ready { cursor } if cursor == "one"));
    assert_eq!(format!("{ready:?}"), "Ready([redacted])");
    for _ in 0..2 {
        assert!(matches!(
            events.next().await.unwrap().unwrap(),
            DeviceEvent::Event { cursor, kind, ids }
                if cursor == "two" && kind == "outbox.changed" && ids == [ITEM]
        ));
    }
    assert!(matches!(
        events.next().await.unwrap().unwrap(),
        DeviceEvent::Reset {
            reason: ResetReason::EpochChanged
        }
    ));
    assert!(events.next().await.unwrap().is_none());
    events.close().await;
    hub.event("stream-closed");

    let mut events = DeviceEvents::open(client.connect(&hub).await, Some("two"))
        .await
        .unwrap();
    assert_eq!(hub.event("stream")["request"], r#"{"after":"two"}"#);
    assert!(events.next().await.unwrap().is_some());
    assert!(events.next().await.unwrap().is_none());
    assert!(events.next().await.unwrap().is_none());

    for expected in [
        ResetReason::CursorExpired,
        ResetReason::EpochChanged,
        ResetReason::ResyncRequired,
    ] {
        let mut events = DeviceEvents::open(client.connect(&hub).await, Some("two"))
            .await
            .unwrap();
        assert!(matches!(
            events.next().await.unwrap(),
            Some(DeviceEvent::Reset { reason }) if reason == expected
        ));
        assert!(events.next().await.unwrap().is_none());
    }
    assert_eq!(hub.stop().unexpected, 0, "a stream was reopened");
}

#[tokio::test]
async fn a_stream_outside_the_contract_ends_with_its_own_error() {
    let long = json!({ "cursor": "c".repeat(513), "type": "ready" }).to_string();
    let cases = [
        (
            "an event first",
            json!({ "frames": [EVENT] }),
            0,
            EventsError::InvalidFrame,
        ),
        (
            "a binary frame",
            json!({ "frames": [READY], "binary": true }),
            0,
            EventsError::InvalidFrame,
        ),
        (
            "a frame that is not JSON",
            json!({ "frames": [READY, "{"] }),
            1,
            EventsError::InvalidFrame,
        ),
        (
            "an unknown frame",
            json!({ "frames": [READY, r#"{"type":"hello"}"#] }),
            1,
            EventsError::InvalidFrame,
        ),
        (
            "an extra member",
            json!({ "frames": [r#"{"cursor":"one","extra":1,"type":"ready"}"#] }),
            0,
            EventsError::InvalidFrame,
        ),
        (
            "a repeated member",
            json!({ "frames": [r#"{"cursor":"one","cursor":"one","type":"ready"}"#] }),
            0,
            EventsError::InvalidFrame,
        ),
        (
            "a cursor over its limit",
            json!({ "frames": [long] }),
            0,
            EventsError::InvalidFrame,
        ),
        (
            "a frame over its limit",
            json!({ "frames": [READY, " ".repeat(65_537)] }),
            1,
            EventsError::InvalidFrame,
        ),
        (
            "a close before the first frame",
            json!({ "then": "close" }),
            0,
            EventsError::Refused,
        ),
        (
            "a lost connection",
            json!({ "frames": [READY], "then": "drop" }),
            1,
            EventsError::Disconnected,
        ),
    ];
    let script: Vec<&Value> = cases.iter().map(|(_, step, _, _)| step).collect();
    let (hub, client) = started(json!(script));
    for (name, _, good, expected) in &cases {
        let mut events = DeviceEvents::open(client.connect(&hub).await, None)
            .await
            .expect(name);
        for _ in 0..*good {
            assert!(events.next().await.expect(name).is_some(), "{name}");
        }
        assert_eq!(events.next().await.expect_err(name), *expected, "{name}");
        assert!(events.next().await.expect(name).is_none(), "{name}");
    }
    assert_eq!(hub.stop().unexpected, 0, "a stream was reopened");
}

#[tokio::test]
async fn a_refused_stream_or_cursor_opens_nothing() {
    let refusal = base64url_encode(br#"{"code":"FORBIDDEN"}"#);
    let (hub, client) = started(json!([{ "status": 403, "body": refusal }, {}, {}]));
    assert_eq!(
        DeviceEvents::open(client.connect(&hub).await, None)
            .await
            .unwrap_err(),
        EventsError::Refused
    );
    let long = "c".repeat(513);
    for cursor in [long.as_str(), "caf\u{e9}"] {
        assert_eq!(
            DeviceEvents::open(client.connect(&hub).await, Some(cursor))
                .await
                .unwrap_err(),
            EventsError::InvalidRequest
        );
    }
    assert_eq!(hub.stop().requests, 1);
}

#[tokio::test]
async fn a_quiet_hub_is_probed_and_only_a_silent_one_ends_the_stream() {
    let (answering, first) = started(json!([{ "frames": [READY], "afterPing": [EVENT] }]));
    let (mute, second) = started(json!([{ "frames": [READY], "mute": true }]));
    let (living, silent) = tokio::join!(
        async {
            let mut events = DeviceEvents::open(first.connect(&answering).await, None)
                .await
                .unwrap();
            assert!(events.next().await.unwrap().is_some());
            events.next().await
        },
        async {
            let mut events = DeviceEvents::open(second.connect(&mute).await, None)
                .await
                .unwrap();
            assert!(events.next().await.unwrap().is_some());
            events.next().await
        }
    );
    assert!(matches!(living, Ok(Some(DeviceEvent::Event { .. }))));
    assert_eq!(silent.unwrap_err(), EventsError::TimedOut);
    for hub in [answering, mute] {
        hub.event("ping");
    }
}

fn hub_routes() -> Vec<Value> {
    serde_json::from_str(HUB_ROUTES).unwrap()
}
/// The product routes that the hub serves or gets next, by name.
fn product_rows() -> Vec<Value> {
    let hub = hub_routes();
    let awaited: Vec<Value> = serde_json::from_str(AWAITED_ROUTES).unwrap();
    for row in &awaited {
        for known in hub.iter().filter(|known| known["id"] == row["id"]) {
            assert_eq!(known["state"], "reserved", "{} is served now", row["id"]);
            for name in ["contract", "method", "path", "capability", "confirmation"] {
                assert_eq!(known[name], row[name], "{}", row["id"]);
            }
        }
    }
    let mut rows: Vec<_> = hub
        .into_iter()
        .chain(awaited)
        .filter(|row| row["contract"] == "product-api" && row["state"] == "served")
        .collect();
    rows.sort_by_key(|row| row["id"].as_str().unwrap().to_owned());
    rows
}
/// An answer that names `RECORD` where the route has to.
fn product_answer(route: &ProductRoute) -> Value {
    let names = route.item.unwrap_or_default().split('/').skip(1);
    let named = names.collect::<Vec<_>>().into_iter().rev();
    let named = named.fold(json!(RECORD), |value, name| json!({ name: value }));
    if route.item.is_some() {
        named
    } else {
        json!({ "synthetic": true })
    }
}
fn product_body(route: &ProductRoute) -> Option<&'static [u8]> {
    (route.request_bytes > 0).then_some(br#"{"synthetic":true}"#.as_slice())
}
fn conversations() -> DeviceRequest {
    DeviceRequest::product("pageConversations", Some(RECORD), None, None).unwrap()
}

#[test]
fn the_catalogues_are_the_hubs_own_routes() {
    let hub = hub_routes();
    let of = |contract: &str| -> Vec<&Value> {
        let rows = hub.iter().filter(|row| row["contract"] == contract);
        rows.collect()
    };
    let line = |id: &Value, method: &Value, path: &Value| format!("{id} {method} {path}");
    for (contract, ours) in [
        (
            "device-api",
            DEVICE_API_ROUTES
                .iter()
                .map(|route| line(&json!(route.id), &json!(route.method), &json!(route.path)))
                .collect::<Vec<_>>(),
        ),
        (
            "hub-runtime",
            HUB_RUNTIME_ROUTES
                .iter()
                .map(|route| line(&json!(route.id), &json!(route.method), &json!(route.path)))
                .collect(),
        ),
    ] {
        let theirs: Vec<_> = of(contract)
            .iter()
            .map(|row| line(&row["id"], &row["method"], &row["path"]))
            .collect();
        assert_eq!(ours, theirs, "{contract}");
    }
    let slack: Vec<_> = SLACK_CONNECT_ROUTES
        .iter()
        .map(|route| line(&json!(route.id), &json!(route.method), &json!(route.path)))
        .collect();
    let theirs: Vec<_> = of("slack-connect")
        .iter()
        .map(|row| line(&row["id"], &row["method"], &row["path"]))
        .collect();
    // The hub lists this route once it serves it.
    assert!(theirs.is_empty() || theirs == slack, "{theirs:?}");
    let theirs: Vec<_> = product_rows()
        .iter()
        .map(|row| {
            assert_eq!(row["confirmation"], "confirmed");
            json!({ "id": row["id"], "method": row["method"], "path": row["path"],
                "parameters": row["parameters"], "requestBytes": row["requestBytes"],
                "responseBytes": row["responseBytes"], "item": row["item"] })
        })
        .collect();
    let ours: Vec<_> = PRODUCT_ROUTES
        .iter()
        .map(|route| {
            let parameters = route.parameters.iter().map(|parameter| {
                json!({
                    "name": parameter.name,
                    "in": if parameter.in_path { "path" } else { "query" },
                    "required": parameter.required,
                    "form": match parameter.form {
                        ParameterForm::Id => "id",
                        ParameterForm::Cursor => "cursor",
                        ParameterForm::Revision => "revision",
                    },
                })
            });
            json!({ "id": route.id, "method": route.method, "path": route.path,
                "parameters": parameters.collect::<Vec<_>>(),
                "requestBytes": route.request_bytes, "responseBytes": route.response_bytes,
                "item": route.item })
        })
        .collect();
    assert_eq!(ours, theirs);
}

#[tokio::test]
async fn every_product_route_carries_its_own_requests_and_answers() {
    let rows = product_rows();
    let mut exchanges = Vec::new();
    for route in PRODUCT_ROUTES {
        let row = rows.iter().find(|row| row["id"] == route.id).unwrap();
        let mut targets: Vec<_> = row["targets"].as_array().unwrap().iter().collect();
        let further = match route.parameters.get(1).map(|parameter| parameter.form) {
            Some(ParameterForm::Id) => RECORD,
            Some(ParameterForm::Revision) => REVISION,
            Some(ParameterForm::Cursor) | None => OLDER,
        };
        for (id, before) in [
            (None, None),
            (Some(RECORD), None),
            (Some(RECORD), Some(further)),
        ] {
            let request = DeviceRequest::product(route.id, id, before, product_body(route));
            let wanted = |value: Option<&str>, at: usize| match route.parameters.get(at) {
                Some(parameter) => value.is_some() || !parameter.required,
                None => value.is_none(),
            };
            assert_eq!(
                request.is_ok(),
                wanted(id, 0) && wanted(before, 1),
                "{} {id:?} {before:?}",
                route.id
            );
            if let Ok(request) = request {
                exchanges.push((route, request, targets.remove(0).clone()));
            }
        }
        assert!(targets.is_empty(), "{}: {targets:?}", route.id);
    }
    let script: Vec<Value> = exchanges
        .iter()
        .map(|(route, ..)| json!({ "text": product_answer(route).to_string() }))
        .collect();
    let expected = u64::try_from(script.len()).unwrap();
    let (hub, client) = started(json!(script));
    for (route, request, target) in &exchanges {
        assert_eq!(request.route(), route.id);
        let received = request.send(client.connect(&hub).await).await.unwrap();
        assert!(received.body() == product_answer(route).to_string().as_bytes());
        let seen = hub.event("request");
        assert_eq!(seen["method"], route.method, "{}", route.id);
        assert_eq!(seen["path"], *target, "{}", route.id);
        let body = product_body(route);
        assert_eq!(seen["type"], json!(body.map(|_| "application/json")));
        assert_eq!(
            seen["body"].as_str().unwrap().as_bytes(),
            body.unwrap_or(b"")
        );
    }
    assert_eq!(
        hub.stop(),
        Seen {
            accepted: expected,
            rejected: 0,
            requests: expected,
            unexpected: 0
        }
    );
}

#[test]
fn product_requests_outside_the_contract_are_refused_before_any_connection() {
    for operation in [
        "",
        "status",
        "admin",
        "events",
        "startGmailFlow",
        "getowner settings",
        "GetOwnerSettings",
        "/api/v1/settings",
        "getOwnerSettings?afterId=",
    ] {
        assert!(DeviceRequest::product(operation, None, None, None).is_err());
        assert!(DeviceRequest::new(operation, Some(RECORD), Some(b"{}")).is_err());
    }
    for route in PRODUCT_ROUTES {
        assert!(DeviceRequest::new(route.id, None, product_body(route)).is_err());
    }
    for id in [
        "",
        "..",
        "../settings",
        "01jaz3w3b6q8m2v0g5t9k4x7rh",
        "81JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "01JAZ3W3B6Q8M2V0G5T9K4X7R",
        "01JAZ3W3B6Q8M2V0G5T9K4X7RH&",
        "01JAZ3W3B6Q8M2V0G5T9K4X7RI",
        "%30%31",
        OLDER,
    ] {
        for operation in [
            "cancelOutboxItem",
            "getAccount",
            "pageAccounts",
            "pageConversations",
        ] {
            let request = DeviceRequest::product(operation, Some(id), None, None);
            assert_eq!(request.unwrap_err(), ExchangeError::InvalidRequest, "{id}");
        }
        let request = DeviceRequest::product("pageOutboxItems", Some(RECORD), Some(id), None);
        assert_eq!(request.unwrap_err(), ExchangeError::InvalidRequest, "{id}");
    }
    let cursors = [
        "",
        ".",
        RECORD,
        "01.01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "-1.01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "+1.01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        ".01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "1..01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "17000000000000000.01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "1700000000000.01jaz3w3b6q8m2v0g5t9k4x7rh",
        "1700000000000.01JAZ3W3B6Q8M2V0G5T9K4X7RH&limit=1000",
        "1700000000000.01JAZ3W3B6Q8M2V0G5T9K4X7RH#",
    ];
    for before in cursors {
        for operation in ["pageConversations", "pageMessages"] {
            let request = DeviceRequest::product(operation, Some(RECORD), Some(before), None);
            assert!(request.is_err(), "{before}");
        }
    }
    for before in [
        "0.01JAZ3W3B6Q8M2V0G5T9K4X7RH",
        "9999999999999999.7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
    ] {
        assert!(DeviceRequest::product("pageMessages", Some(RECORD), Some(before), None).is_ok());
    }
    let revisions =
        |after: &str| DeviceRequest::product("pageDraftRevisions", Some(RECORD), Some(after), None);
    for after in ["0", "1", "999999999999999"] {
        assert!(revisions(after).is_ok(), "{after}");
    }
    for after in [
        "",
        "-1",
        "+1",
        "01",
        "00",
        "1.5",
        "1e3",
        "0x10",
        "1&limit=1000",
        "1000000000000000",
        "\u{661}",
        RECORD,
        OLDER,
    ] {
        assert!(revisions(after).is_err(), "{after}");
    }
    let settings =
        |body: Option<&[u8]>| DeviceRequest::product("putOwnerSettings", None, None, body);
    let padded = |length: usize| {
        let mut body = br#"{"synthetic":true}"#.to_vec();
        body.resize(length, b' ');
        body
    };
    assert!(settings(Some(&padded(4096))).is_ok());
    for body in [
        None,
        Some(b"".to_vec()),
        Some(b"{".to_vec()),
        Some(b"[]".to_vec()),
        Some(b"null".to_vec()),
        Some(br#"{"a":1,"a":1}"#.to_vec()),
        Some(b"{\"a\":\"\xff\"}".to_vec()),
        Some(padded(4097)),
    ] {
        assert!(settings(body.as_deref()).is_err());
    }
    for (operation, limit) in [
        ("discardDraft", 4096),
        ("requestDraftSend", 1024),
        ("saveDraftRevision", 1_048_576),
        ("startReplyDraft", 4096),
    ] {
        let change =
            |body: Option<&[u8]>| DeviceRequest::product(operation, Some(RECORD), None, body);
        assert!(change(Some(&padded(limit))).is_ok(), "{operation}");
        assert!(change(Some(&padded(limit + 1))).is_err(), "{operation}");
        assert!(change(None).is_err(), "{operation}");
    }
    for (operation, id) in [
        ("acknowledgeSchedulingNotice", None),
        ("cancelOutboxItem", Some(RECORD)),
        ("getOwnerSettings", None),
        ("getAccount", Some(RECORD)),
        ("pageConversations", Some(RECORD)),
    ] {
        assert!(DeviceRequest::product(operation, id, None, None).is_ok());
        for body in [b"".as_slice(), b"{}"] {
            assert!(DeviceRequest::product(operation, id, None, Some(body)).is_err());
        }
    }
    assert_eq!(
        format!("{:?}", conversations()),
        "DeviceRequest { route: \"pageConversations\", .. }"
    );
}

#[tokio::test]
async fn the_largest_draft_is_saved_and_answered_whole() {
    let padded = |text: String, length: usize| {
        let mut bytes = text.into_bytes();
        bytes.resize(length, b' ');
        String::from_utf8(bytes).unwrap()
    };
    let named = |id: &str| json!({ "current": { "draft": { "id": id } } }).to_string();
    let draft = padded(json!({ "synthetic": "draft" }).to_string(), 1_048_576);
    let answer = padded(named(RECORD), 2_162_688);
    let request = DeviceRequest::product(
        "saveDraftRevision",
        Some(RECORD),
        None,
        Some(draft.as_bytes()),
    )
    .unwrap();
    let (hub, client) = started(json!([
        { "text": answer },
        { "text": padded(named(RECORD), 2_162_689) },
        { "text": named(ITEM) },
    ]));
    let received = request.send(client.connect(&hub).await).await.unwrap();
    assert!(received.body() == answer.as_bytes());
    for problem in ["one byte too long", "another draft"] {
        let error = request.send(client.connect(&hub).await).await.unwrap_err();
        assert_eq!(error, ExchangeError::InvalidAnswer, "{problem}");
    }
    for _ in 0..3 {
        assert!(hub.event("request")["body"] == draft.as_str());
    }
    assert_eq!(hub.stop().unexpected, 0);
}

#[tokio::test]
async fn a_product_answer_is_bounded_strict_and_about_the_requested_item() {
    let sized = |length: usize| {
        let mut body = format!(r#"{{"accountId":"{RECORD}"}}"#).into_bytes();
        body.resize(length, b' ');
        json!({ "body": base64url_encode(&body) })
    };
    let text = |text: &str| json!({ "text": text });
    let refusal = |status: u16, code: &str| json!({ "status": status, "text": json!({ "code": code }).to_string() });
    let cases = [
        ("the largest answer", sized(1_048_576), None),
        (
            "an answer one byte too long",
            sized(1_048_577),
            Some("HUB_ANSWER_INVALID"),
        ),
        (
            "another account",
            text(&format!(r#"{{"accountId":"{ITEM}"}}"#)),
            Some("HUB_ANSWER_INVALID"),
        ),
        (
            "no account",
            text(&format!(r#"{{"id":"{RECORD}"}}"#)),
            Some("HUB_ANSWER_INVALID"),
        ),
        (
            "the account twice",
            text(&format!(
                r#"{{"accountId":"{ITEM}","accountId":"{RECORD}"}}"#
            )),
            Some("HUB_ANSWER_INVALID"),
        ),
        ("a list", text("[]"), Some("HUB_ANSWER_INVALID")),
        ("nothing", text(""), Some("HUB_ANSWER_INVALID")),
        (
            "a redirect",
            json!({ "status": 307, "headers": ["location: /api/v1/settings"] }),
            Some("HUB_ANSWER_INVALID"),
        ),
        (
            "a refused query",
            refusal(400, "INVALID_REQUEST"),
            Some("INVALID_REQUEST"),
        ),
        (
            "a revoked device",
            refusal(403, "FORBIDDEN"),
            Some("FORBIDDEN"),
        ),
        (
            "an unknown account",
            refusal(404, "NOT_FOUND"),
            Some("NOT_FOUND"),
        ),
        (
            "a busy hub",
            refusal(503, "UNAVAILABLE"),
            Some("UNAVAILABLE"),
        ),
        (
            "a refusal with another status",
            refusal(404, "FORBIDDEN"),
            Some("HUB_ANSWER_INVALID"),
        ),
        (
            "a cut answer",
            json!({ "drop": true }),
            Some("HUB_UNANSWERED"),
        ),
    ];
    let script: Vec<&Value> = cases.iter().map(|(_, step, _)| step).collect();
    let (hub, client) = started(json!(script));
    let request = conversations();
    for (name, _, expected) in &cases {
        let result = request.send(client.connect(&hub).await).await;
        assert_eq!(result.err().map(ExchangeError::code), *expected, "{name}");
    }
    let seen = hub.stop();
    assert_eq!(
        (seen.requests, seen.unexpected),
        (u64::try_from(cases.len()).unwrap(), 0),
        "an answer was followed or a request repeated"
    );
}
