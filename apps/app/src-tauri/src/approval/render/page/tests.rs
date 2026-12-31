use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::PATHS;
use crate::approval::{
    desk::Desk,
    panel::{Block, Button, Fact, Form, Next, Panel, Press, Style, Tone, Work},
    render::{Moment, View, text::Text},
    send::{
        SendPanel,
        hub::{Answer, Changes, Failure, Parties, SendHub, Signed},
    },
    snapshot::{
        Refusal, Review,
        tests::{Answers, EXPIRES_AT, OUTBOX, OWNER, RUN, chat, email, email_content, revision},
    },
    time::Clock,
};

/// A hub that nobody asks: these tests only look at the window.
struct NoHub;
impl SendHub for NoHub {
    fn parties(&self) -> Answer<'_, Parties> {
        unreachable!()
    }
    fn ask<'a>(
        &'a self,
        _: &'static str,
        _: Option<&'a str>,
        _: Option<zeroize::Zeroizing<Vec<u8>>>,
    ) -> Answer<'a, Vec<u8>> {
        unreachable!()
    }
    fn sign(
        &self,
        _: draftyak_protocol::statements::send::SendStatement,
    ) -> Result<Signed, Failure> {
        unreachable!()
    }
    fn follow(&self, _: &str) -> Box<dyn Changes> {
        unreachable!()
    }
}

fn show(desk: &Desk, read: Result<Review, Refusal>, clock: &Clock) -> u64 {
    let now = clock.clone();
    let now = Arc::new(move || now.clone());
    desk.open(Box::new(SendPanel::new(
        Arc::new(NoHub),
        OUTBOX.into(),
        read,
        now,
    )))
}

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
    assert_eq!(
        data(&desk, "/clock.json", &clock()),
        json!({"serial": 0, "busy": false, "blocked": false})
    );
    assert!(desk.shown().is_none());
}

#[test]
fn the_open_item_is_served_exactly_and_its_clock_moves() {
    let desk = Desk::default();
    let review = || Answers::new(&email(), &json!([])).check();
    let serial = show(&desk, review(), &clock());
    let expected = review().unwrap();
    let shown = data(&desk, "/review.json", &clock());
    assert_eq!(
        (&shown["state"], &shown["serial"], &shown["busy"]),
        (&json!("open"), &json!(serial), &json!(false))
    );
    assert_eq!(
        shown["form"]["blocks"][0],
        json!({"kind": "review", "view": View::new(&expected, &clock()).unwrap()})
    );
    let ended = Clock::new(EXPIRES_AT, Some("Europe/London"));
    for (now, blocked) in [(clock(), false), (ended, true)] {
        let mut moment = serde_json::to_value(Moment::new(&expected, &now)).unwrap();
        moment["serial"] = json!(serial);
        moment["busy"] = json!(false);
        moment["blocked"] = json!(blocked);
        assert_eq!(data(&desk, "/clock.json", &now), moment);
    }
    let (_, form) = desk.shown().unwrap();
    assert_eq!(
        form.review().unwrap().content_hash(),
        expected.content_hash()
    );
}

#[test]
fn each_change_takes_a_new_number_and_leaves_nothing_behind() {
    let desk = Desk::default();
    let email = Answers::new(&email(), &json!([]));
    let chat = Answers::new(&chat(), &json!([]));
    let first = show(&desk, email.check(), &clock());
    let second = show(&desk, chat.check(), &clock());
    assert!(second > first);
    let shown = data(&desk, "/review.json", &clock());
    assert_eq!(shown["form"]["title"], "Review chat message");
    assert_eq!(shown["form"]["blocks"][0]["view"].get("subject"), None);

    // The same item again is still a new number: an earlier look at it no longer counts.
    let third = show(&desk, chat.check(), &clock());
    assert!(third > second);

    let fourth = show(&desk, Err(Refusal::ContentMismatch), &clock());
    let refused = data(&desk, "/review.json", &clock());
    assert_eq!(refused["form"]["title"], "This message can't be shown");
    assert_eq!(
        refused["form"]["blocks"],
        json!([
            {"kind": "notice", "tone": "warning", "text": "The message doesn't match its hash."},
            {"kind": "text", "text": "REVIEW_CONTENT_MISMATCH"}
        ])
    );
    assert_eq!(
        data(&desk, "/clock.json", &clock()),
        json!({"serial": fourth, "busy": false, "blocked": false})
    );
    assert!(desk.shown().unwrap().1.review().is_none());

    show(&desk, email.check(), &clock());
    let last = desk.clear();
    assert_eq!(
        data(&desk, "/review.json", &clock()),
        json!({"state": "empty", "serial": last})
    );
    assert!(desk.shown().is_none());
}

#[test]
fn an_item_that_cannot_be_rendered_is_refused_not_shown_in_part() {
    let links: String = (0..600)
        .map(|n| format!("https://h{n}.example/ "))
        .collect();
    let mut snapshot = email();
    snapshot["body"]["text"] = json!(links);
    let desk = Desk::default();
    show(&desk, Answers::new(&snapshot, &json!([])).check(), &clock());
    let shown = data(&desk, "/review.json", &clock());
    assert_eq!(shown["form"]["blocks"][1]["text"], "REVIEW_TOO_MANY_LINKS");
    assert!(desk.shown().unwrap().1.review().is_none());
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
        "WebSocket",
        "XMLHttpRequest",
        "\\u",
    ] {
        assert!(!script.contains(escape), "{escape}");
    }
    // The page asks the app for two things only, both in one place.
    assert_eq!(script.matches("__TAURI").count(), 1);
    assert_eq!(script.matches("call(\"").count(), 2);
    for command in ["call(\"panel_press\"", "call(\"panel_close\""] {
        assert_eq!(script.matches(command).count(), 1, "{command}");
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

/// Every kind of block at once, with hostile text wherever a form takes text from outside.
struct Everything;

impl Panel for Everything {
    fn form(&self) -> Form {
        let hostile = "<img src=x onerror=\"window.ran=1\">\u{202e}gpj.exe";
        Form {
            title: "Sample form",
            blocks: vec![
                Block::Text {
                    text: hostile.into(),
                },
                Block::Notice {
                    tone: Tone::Info,
                    text: "A quiet notice".into(),
                },
                Block::Notice {
                    tone: Tone::Danger,
                    text: "A loud notice".into(),
                },
                Block::Facts {
                    facts: vec![Fact {
                        label: "Name",
                        value: Text::line(hostile),
                        note: Some("As it calls itself".into()),
                    }],
                },
                Block::Code {
                    label: "Compare these",
                    groups: vec!["ABCD".into(), "EF23".into(), "WXYZ".into()],
                },
                Block::Entry {
                    name: "code",
                    label: "Pairing code",
                    hint: Some("From the other computer"),
                    max: 12,
                },
                Block::Secret {
                    name: "pin",
                    label: "PIN",
                    hint: None,
                    digits: true,
                    max: 8,
                },
                Block::Check {
                    name: "NEW_RECIPIENT",
                    label: "I have checked it".into(),
                    detail: Some(Text::line(hostile)),
                    required: true,
                    on: false,
                },
                Block::Check {
                    name: "later",
                    label: "Ask me later".into(),
                    detail: None,
                    required: false,
                    on: true,
                },
            ],
            problem: None,
            buttons: vec![
                Button {
                    action: "go",
                    label: "Go on",
                    style: Style::Main,
                    enabled: true,
                },
                Button {
                    action: "forget",
                    label: "Forget",
                    style: Style::Danger,
                    enabled: true,
                },
            ],
            waiting: false,
        }
    }

    fn press(&mut self, _: Press) -> Work<'_> {
        Box::pin(async { Next::Again })
    }
}

#[test]
fn the_browser_test_loads_what_the_desk_answers() {
    let desk = Desk::default();
    let now = Clock::new(1_792_166_400_000, Some("America/Chicago"));
    let mut states = Map::new();
    for name in ["hostile", "chat", "refused", "form"] {
        match name {
            "hostile" => show(&desk, hostile().check(), &now),
            "chat" => show(&desk, Answers::new(&chat(), &json!([])).check(), &now),
            "refused" => show(&desk, Err(Refusal::ContentMismatch), &now),
            _ => desk.open(Box::new(Everything)),
        };
        let state = json!({
            "review": data(&desk, "/review.json", &now), "clock": data(&desk, "/clock.json", &now)
        });
        states.insert(name.into(), state);
        desk.clear();
    }
    let states = Value::Object(states);
    let expected: Value = serde_json::from_str(include_str!("fixtures/window.json")).unwrap();
    assert!(
        states == expected,
        "FIXTURE {}",
        serde_json::to_string(&states).unwrap()
    );
}
