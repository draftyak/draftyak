use serde_json::{Map, Value, json};

use super::{Desk, PATHS};
use crate::approval::{
    render::{Moment, View},
    snapshot::{
        Refusal,
        tests::{Answers, EXPIRES_AT, OWNER, RUN, chat, email, email_content, revision},
    },
    time::Clock,
};

fn clock() -> Clock {
    Clock::new(EXPIRES_AT - 60 * 60_000, Some("America/Chicago"))
}

fn data(desk: &Desk, path: &str, clock: &Clock) -> Value {
    let (mime, body) = desk.page(path, clock).unwrap();
    assert_eq!(mime, "application/json");
    serde_json::from_slice(&body).unwrap()
}

#[test]
fn an_empty_desk_says_so() {
    let desk = Desk::default();
    assert_eq!(
        data(&desk, "/review.json", &clock()),
        json!({"state": "empty", "serial": 0})
    );
    assert_eq!(data(&desk, "/clock.json", &clock()), json!({"serial": 0}));
    assert!(desk.current().is_none());
}

#[test]
fn the_open_item_is_served_exactly_and_its_clock_moves() {
    let desk = Desk::default();
    let review = || Answers::new(&email(), &json!([])).check();
    assert_eq!(desk.show(review(), &clock()), 1);
    let expected = review().unwrap();
    assert_eq!(
        data(&desk, "/review.json", &clock()),
        json!({"state": "open", "serial": 1, "view": View::new(&expected, &clock()).unwrap()})
    );
    let ended = Clock::new(EXPIRES_AT, Some("Europe/London"));
    for now in [clock(), ended] {
        let mut moment = serde_json::to_value(Moment::new(&expected, &now)).unwrap();
        moment["serial"] = json!(1);
        assert_eq!(data(&desk, "/clock.json", &now), moment);
    }
    let (serial, current) = desk.current().unwrap();
    assert_eq!(serial, 1);
    assert_eq!(current.content_hash(), expected.content_hash());
}

#[test]
fn each_change_takes_a_new_number_and_leaves_nothing_behind() {
    let desk = Desk::default();
    desk.show(Answers::new(&email(), &json!([])).check(), &clock());
    assert_eq!(
        desk.show(Answers::new(&chat(), &json!([])).check(), &clock()),
        2
    );
    let shown = data(&desk, "/review.json", &clock());
    assert_eq!(shown["view"]["title"], "Review chat message");
    assert_eq!(shown["view"].get("subject"), None);

    // The same item again is still a new number: an earlier look at it no longer counts.
    desk.show(Answers::new(&chat(), &json!([])).check(), &clock());
    assert_eq!(desk.current().unwrap().0, 3);

    assert_eq!(desk.show(Err(Refusal::ContentMismatch), &clock()), 4);
    assert_eq!(
        data(&desk, "/review.json", &clock()),
        json!({
            "state": "refused", "serial": 4, "code": "REVIEW_CONTENT_MISMATCH",
            "text": "The message doesn't match its hash."
        })
    );
    assert_eq!(data(&desk, "/clock.json", &clock()), json!({"serial": 4}));
    assert!(desk.current().is_none());

    desk.show(Answers::new(&email(), &json!([])).check(), &clock());
    assert_eq!(desk.clear(), 6);
    assert_eq!(
        data(&desk, "/review.json", &clock()),
        json!({"state": "empty", "serial": 6})
    );
    assert!(desk.current().is_none());
}

#[test]
fn an_item_that_cannot_be_rendered_is_refused_not_shown_in_part() {
    let links: String = (0..600)
        .map(|n| format!("https://h{n}.example/ "))
        .collect();
    let mut snapshot = email();
    snapshot["body"]["text"] = json!(links);
    let desk = Desk::default();
    desk.show(Answers::new(&snapshot, &json!([])).check(), &clock());
    assert_eq!(
        data(&desk, "/review.json", &clock())["code"],
        "REVIEW_TOO_MANY_LINKS"
    );
    assert!(desk.current().is_none());
}

#[test]
fn only_the_listed_paths_exist() {
    let desk = Desk::default();
    for path in PATHS {
        assert!(desk.page(path, &clock()).is_some(), "{path}");
    }
    for path in [
        "",
        "/",
        "index.html",
        "/ready.js",
        "/review.json/",
        "/Review.json",
    ] {
        assert!(desk.page(path, &clock()).is_none(), "{path}");
    }
}

#[test]
fn the_documents_hold_no_inline_code_and_no_way_out() {
    let desk = Desk::default();
    let text = |path: &str| String::from_utf8(desk.page(path, &clock()).unwrap().1.into()).unwrap();
    let document = text("/index.html");
    assert_eq!(document.matches("<script").count(), 1);
    assert!(document.contains(r#"<script src="review.js"></script>"#));
    for inline in [
        "<style",
        " style=",
        "<a ",
        "<form",
        "<iframe",
        " on",
        "javascript:",
    ] {
        assert!(!document.contains(inline), "{inline}");
    }
    let (script, style) = (text("/review.js"), text("/review.css"));
    for escape in [
        "innerHTML",
        "outerHTML",
        "insertAdjacent",
        "document.write",
        "parseFromString",
        "createContextualFragment",
        "eval",
        "Function(",
        "import",
        "href",
        "src",
        "location",
        "Storage",
        "indexedDB",
        "caches",
        "cookie",
        "serviceWorker",
        "Worker(",
        "postMessage",
        "__TAURI",
        "WebSocket",
        "XMLHttpRequest",
        "\\u",
    ] {
        assert!(!script.contains(escape), "{escape}");
    }
    for outside in ["url(", "@import", "http", "content:"] {
        assert!(!style.contains(outside), "{outside}");
    }
}

/// A message that tries everything at once, from a scheduled reply on a test hub.
fn hostile() -> Answers {
    let markup = "<img src=x onerror=\"window.ran=1\"><script>window.ran=1</script>";
    let text = format!(
        "{markup}\nPay\u{200b} 900 EUR at https://bank.example@evil.example/login\n\
         \u{5e9}\u{5dc}\u{5d5}\u{5dd}, 100.{}PS: {}\n",
        "\n".repeat(60),
        "w".repeat(900)
    );
    let to = ["ops@xn--pypal-4ve.example", "ann@example.test"];
    let file = |name: String| {
        json!({
            "filename": name, "contentType": "application/pdf", "size": 12_345,
            "sha256": "d".repeat(64)
        })
    };
    let files = [
        file(format!("{markup}\u{202e}fdp.exe")),
        file(format!("invoice.pdf{}.exe", " ".repeat(80))),
    ];
    let mut snapshot = email();
    snapshot["conversation"] = json!(RUN);
    snapshot["email"] = json!({
        "from": "owner@example.test", "to": to, "cc": [], "bcc": ["audit@example.test"],
        "subject": format!("Re: {markup}"), "inReplyTo": "<a@example.test>",
        "references": ["<a@example.test>"]
    });
    snapshot["body"] = json!({"text": text, "footer": format!("\n{markup}")});
    snapshot["attachments"] = json!(files);
    snapshot["schedule"] = json!({
        "kind": "at", "notBefore": 1_792_252_800_000_u64, "zone": "Australia/Lord_Howe",
        "localWallTime": "2026-10-18T03:00+11:00", "latenessSec": 3600, "holdIfNewInbound": true
    });
    snapshot["source"]["rev"] = json!(2);
    snapshot["source"]["authors"] =
        json!([{"kind": "owner", "id": OWNER}, {"kind": "ai", "id": RUN}]);

    let mut answers = Answers::new(
        &snapshot,
        &json!([
            {"code": "TOOL_CONTEXT_USED", "severity": "info"},
            {"code": "NEW_RECIPIENT", "severity": "ack", "detail": to[0]},
            {"code": "EXTERNAL_LINK", "severity": "ack", "detail": "evil.example"},
            {"code": "INVISIBLE_CHARS", "severity": "ack"},
            {"code": "SUSPECTED_INSTRUCTIONS", "severity": "advisory"}
        ]),
    );
    let mut saved = email_content(&to, &format!("Re: {markup}"), &text);
    saved["bcc"] = json!(["audit@example.test"]);
    saved["attachments"] = files
        .iter()
        .map(|file| {
            let mut file = file.clone();
            file["blobId"] = json!(RUN);
            file
        })
        .collect();
    answers.revisions = Some(json!([
        revision(
            1,
            "owner",
            &email_content(&to[1..], "Re: Invoice", "Pay 100 EUR.\n")
        ),
        revision(2, "ai", &saved),
    ]));
    answers.status["testUpstreams"] = json!(true);
    answers.review["requiredUsers"] = json!([OWNER, RUN]);
    answers
}

#[test]
fn the_browser_test_loads_what_the_desk_answers() {
    let desk = Desk::default();
    let mut states = Map::new();
    for (name, review) in [
        ("hostile", hostile().check()),
        ("chat", Answers::new(&chat(), &json!([])).check()),
        ("refused", Err(Refusal::ContentMismatch)),
    ] {
        assert!(name == "refused" || review.is_ok(), "{review:?}");
        let now = Clock::new(1_792_166_400_000, Some("America/Chicago"));
        desk.show(review, &now);
        let state = json!({
            "review": data(&desk, "/review.json", &now), "clock": data(&desk, "/clock.json", &now)
        });
        states.insert(name.into(), state);
    }
    let states = Value::Object(states);
    let expected: Value = serde_json::from_str(include_str!("fixtures/window.json")).unwrap();
    assert!(
        states == expected,
        "FIXTURE {}",
        serde_json::to_string(&states).unwrap()
    );
}
