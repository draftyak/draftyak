//! A model module takes the place of a real one. It has the bounds that a crate without any type
//! of this app would set.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use draftyak_transport::{
    device_request::{DeviceRead, MAX_READ_BYTES, RawAnswer},
    key_store::testing::TestStore,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{
    Extension, Failure, KIND_AMBIGUOUS, KIND_UNKNOWN, Later, MAX_ADDRESS, Reach, WebAddress, all,
    find,
};
use crate::{
    approval::{panel::Fact, render::text::Text},
    transport_adapter::{
        HubClient,
        tests::{PROFILE, hub::HubKey, opened, paired},
    },
};

const LINK: &str = "model.link";
const PAGE: &str = "https://pages.example/link?for=01JAZ3W3B6Q8M2V0G5T9K4X7RC";
const NO_ANSWER: Failure = Failure {
    code: "MODEL_NO_ANSWER",
    sentence: "The hub didn't answer, so no page opened.",
};
const NO_PAGE: Failure = Failure {
    code: "MODEL_NO_PAGE",
    sentence: "The hub gave no page.",
};
const NOT_OPENED: Failure = Failure {
    code: "MODEL_NOT_OPENED",
    sentence: "The page didn't open in your browser.",
};

/// Asks the hub until it has a page, then opens the page.
async fn link<Body, Reading, Pausing, Opening>(
    path: String,
    mut read: impl FnMut(String) -> Reading,
    mut pause: impl FnMut(Duration) -> Pausing,
    open: impl FnOnce(String) -> Opening,
) -> Result<(), Failure>
where
    Body: AsRef<[u8]>,
    Reading: Future<Output = Option<(u16, Body)>>,
    Pausing: Future<Output = ()>,
    Opening: Future<Output = bool>,
{
    let page = loop {
        match read(path.clone()).await.ok_or(NO_ANSWER)? {
            (503, _) => pause(Duration::from_millis(500)).await,
            (200, body) => break String::from_utf8(body.as_ref().to_vec()).map_err(|_| NO_PAGE)?,
            _ => return Err(NO_PAGE),
        }
    };
    open(page).await.then_some(()).ok_or(NOT_OPENED)
}

struct Model(&'static [&'static str]);
impl Extension for Model {
    fn kinds(&self) -> &'static [&'static str] {
        self.0
    }

    fn review(
        &self,
        kind: &str,
        subject: &Value,
    ) -> Result<(&'static str, Vec<Fact>), &'static str> {
        let name = subject["name"].as_str().ok_or("MODEL_SUBJECT_INVALID")?;
        let facts = [("Kind", kind), ("Name", name)].map(|(label, text)| Fact {
            label,
            value: Text::line(text),
            note: None,
        });
        Ok(("Link the model", facts.into()))
    }

    fn after(&self, op: String, _: Value, reach: Reach) -> Later<Result<(), Failure>> {
        let Reach { read, pause, open } = reach;
        Box::pin(async move {
            link(
                format!("/device/v1/model/{op}/page"),
                |path| {
                    let answer = read(path);
                    async move { answer.await.map(|answer| (answer.status, answer.body)) }
                },
                pause,
                |page| async move {
                    match WebAddress::new(&page) {
                        Some(address) => open(address).await,
                        None => false,
                    }
                },
            )
            .await
        })
    }
}

fn modules(kinds: &[&'static [&'static str]]) -> Vec<Box<dyn Extension>> {
    let module = |kinds: &&'static [&'static str]| Box::new(Model(kinds)) as Box<dyn Extension>;
    kinds.iter().map(module).collect()
}

#[test]
fn a_kind_goes_to_its_one_module_and_anything_else_is_refused() {
    let apart = modules(&[&[LINK, "model.unlink"], &["other.link"]]);
    for (kind, kinds) in [
        (LINK, &[LINK, "model.unlink"][..]),
        ("model.unlink", &[LINK, "model.unlink"]),
        ("other.link", &["other.link"]),
    ] {
        assert_eq!(find(&apart, kind).unwrap().kinds(), kinds);
    }
    for kind in [
        "",
        "model",
        "model.",
        "model.link ",
        "Model.link",
        "model.link.more",
        "security.pin-change",
    ] {
        assert_eq!(find(&apart, kind).err(), Some(KIND_UNKNOWN), "{kind:?}");
    }
    for shared in [
        modules(&[&[LINK, "model.unlink"], &["other.link", LINK]]),
        modules(&[&["other.link", LINK], &[LINK, "model.unlink"]]),
        modules(&[&[LINK, "model.unlink"], &[LINK], &["other.link"], &[LINK]]),
    ] {
        assert_eq!(find(&shared, LINK).err(), Some(KIND_AMBIGUOUS));
        assert!(find(&shared, "model.unlink").is_ok());
        assert!(find(&shared, "other.link").is_ok());
    }
    assert!(all().is_empty());
    assert_eq!(find(&all(), LINK).err(), Some(KIND_UNKNOWN));
}

#[test]
fn a_review_is_a_title_with_facts_or_a_code() {
    let modules = modules(&[&[LINK]]);
    let review = |subject: Value| find(&modules, LINK)?.review(LINK, &subject);
    let (title, facts) = review(json!({ "name": "A\u{202e}B" })).unwrap();
    assert_eq!(title, "Link the model");
    assert_eq!(
        serde_json::to_value(facts).unwrap(),
        json!([
            { "label": "Kind", "value": [LINK] },
            { "label": "Name", "value": ["A", { "mark": "U+202E", "times": 1 }, "B"] },
        ])
    );
    assert_eq!(review(json!({})).err(), Some("MODEL_SUBJECT_INVALID"));
}

/// Gives `answers` in turn and writes down everything that is asked for.
fn reach(answers: &[Option<(u16, &str)>], opens: bool) -> (Reach, Arc<Mutex<Vec<String>>>) {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let note = |asked: &Arc<Mutex<Vec<String>>>| {
        let asked = asked.clone();
        move |entry: String| asked.lock().unwrap().push(entry)
    };
    let (reads, pauses, pages) = (note(&asked), note(&asked), note(&asked));
    let answers: VecDeque<_> = answers
        .iter()
        .map(|answer| {
            answer.map(|(status, body)| RawAnswer {
                status,
                body: Zeroizing::new(body.as_bytes().to_vec()),
            })
        })
        .collect();
    let answers = Mutex::new(answers);
    let reach = Reach {
        read: Box::new(move |path| {
            reads(format!("read {path}"));
            let answer = answers
                .lock()
                .unwrap()
                .pop_front()
                .expect("a read too many");
            Box::pin(async move { answer })
        }),
        pause: Box::new(move |time| {
            pauses(format!("pause {time:?}"));
            Box::pin(tokio::task::yield_now())
        }),
        open: Box::new(move |address| {
            pages(format!("open {} {}", address.host(), address.as_str()));
            Box::pin(async move { opens })
        }),
    };
    (reach, asked)
}

#[tokio::test]
async fn what_follows_an_operation_runs_on_without_its_module_and_opens_one_checked_page() {
    let read = "read /device/v1/model/OP/page".to_owned();
    let opened = format!("open pages.example {PAGE}");
    let pause = "pause 500ms".to_owned();
    for (answers, opens, result, expected) in [
        (
            vec![Some((503, "{}")), Some((503, "{}")), Some((200, PAGE))],
            true,
            Ok(()),
            vec![&read, &pause, &read, &pause, &read, &opened],
        ),
        (
            vec![Some((200, PAGE))],
            false,
            Err(NOT_OPENED),
            vec![&read, &opened],
        ),
        (
            vec![Some((200, "http://pages.example/link"))],
            true,
            Err(NOT_OPENED),
            vec![&read],
        ),
        (vec![Some((404, "{}"))], true, Err(NO_PAGE), vec![&read]),
        (
            vec![Some((503, "{}")), None],
            true,
            Err(NO_ANSWER),
            vec![&read, &pause, &read],
        ),
    ] {
        let modules = modules(&[&[LINK]]);
        let (reach, asked) = reach(&answers, opens);
        let after = find(&modules, LINK)
            .unwrap()
            .after("OP".to_owned(), json!({}), reach);
        drop(modules);
        assert_eq!(tokio::spawn(after).await.unwrap(), result);
        assert_eq!(asked.lock().unwrap().iter().collect::<Vec<_>>(), expected);
    }
}

/// [`Reach::read`] as the app fills it.
async fn read(client: HubClient, path: String) -> Option<RawAnswer> {
    let read = DeviceRead::new(&path, MAX_READ_BYTES).ok()?;
    client.read(&read).await.ok()
}

#[tokio::test]
async fn a_module_reads_through_the_apps_own_connection_to_its_hub() {
    let path = "/device/v1/model/OP/page";
    let page = format!("https://pages.example/link?for={}", "a".repeat(6_000));
    let (records, key) = (TestStore::new(), HubKey::new());
    let script = json!([
        { "status": 503, "text": r#"{"code":"UNAVAILABLE"}"# },
        { "text": page },
        { "status": 404, "text": r#"{"code":"NOT_FOUND"}"# },
        { "text": "a".repeat(MAX_READ_BYTES) },
        { "text": "a".repeat(MAX_READ_BYTES + 1) },
        { "status": 302, "headers": ["location: /device/v1/status"] },
        { "drop": true },
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let (reading, pages) = (client.clone(), Arc::new(Mutex::new(Vec::new())));
    let shown = pages.clone();
    let reach = Reach {
        read: Box::new(move |path| Box::pin(read(reading.clone(), path))),
        pause: Box::new(|_| Box::pin(tokio::task::yield_now())),
        open: Box::new(move |address| {
            shown.lock().unwrap().push(address.as_str().to_owned());
            Box::pin(async { true })
        }),
    };
    let after = Model(&[LINK]).after("OP".to_owned(), json!({}), reach);
    assert_eq!(tokio::spawn(after).await.unwrap(), Ok(()));
    assert_eq!(*pages.lock().unwrap(), [page]);

    let read = |path: &str| read(client.clone(), path.to_owned());
    for (status, length) in [(404, 20), (200, MAX_READ_BYTES)] {
        let answer = read(path).await.unwrap();
        assert_eq!((answer.status, answer.body.len()), (status, length));
    }
    for _ in 0..3 {
        assert!(read(path).await.is_none());
    }
    for elsewhere in ["/host/v1/a", "/device/v1/../host", "https://b.example/", ""] {
        assert!(read(elsewhere).await.is_none(), "{elsewhere}");
    }
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (7, 0));
}

#[tokio::test]
async fn a_modules_refused_read_makes_the_app_ask_about_this_device_again() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let script = json!([
        { "status": 404, "text": r#"{"code":"NOT_FOUND"}"# },
        { "status": 403, "text": r#"{"code":"FORBIDDEN"}"# },
    ]);
    let (hub, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let doubts = client.trust().doubts();
    for (status, doubted) in [(404, false), (403, true)] {
        let answer = read(client.clone(), "/device/v1/model/OP/page".to_owned()).await;
        assert_eq!(answer.unwrap().status, status);
        assert_eq!(doubts.has_changed().unwrap(), doubted);
    }
    assert_eq!(hub.stop().unexpected, 0);
}

#[tokio::test]
async fn a_modules_read_ends_with_the_trust_in_the_hub() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let (hub, _) = paired(&records, PROFILE, &key, json!([{ "silent": true }])).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let started = Instant::now();
    let reading = tokio::spawn(read(client.clone(), "/device/v1/model/OP/page".to_owned()));
    let hub = tokio::task::spawn_blocking(move || {
        hub.event("request");
        hub
    })
    .await
    .unwrap();
    client.trust().forget().await.unwrap();
    assert!(reading.await.unwrap().is_none());
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(hub.stop().unexpected, 0);
}

#[test]
fn only_an_https_page_on_the_default_port_opens_under_the_host_that_is_shown() {
    for (text, opened, host) in [
        ("https://a.example/", "https://a.example/", "a.example"),
        (
            "https://a.example:443/b?c=d%20e&f='g'",
            "https://a.example/b?c=d%20e&f=%27g%27",
            "a.example",
        ),
        ("HTTPS://A.Example?b", "https://a.example/?b", "a.example"),
        (
            r"https://a.example\@b.example/",
            "https://a.example/@b.example/",
            "a.example",
        ),
        (
            "https://xn--bcher-kva.example/",
            "https://xn--bcher-kva.example/",
            "xn--bcher-kva.example",
        ),
        (
            "https://[2001:db8::1]/",
            "https://[2001:db8::1]/",
            "[2001:db8::1]",
        ),
        ("https://0x7f.1/", "https://127.0.0.1/", "127.0.0.1"),
        (
            "https://a%2Eb_c.example/",
            "https://a.b_c.example/",
            "a.b_c.example",
        ),
        (
            "https://b%C3%BCcher.example/",
            "https://xn--bcher-kva.example/",
            "xn--bcher-kva.example",
        ),
    ] {
        let address = WebAddress::new(text).expect(text);
        assert_eq!((address.as_str(), address.host()), (opened, host));
        assert_eq!(format!("{address:?}"), "WebAddress([redacted])");
    }
    for text in [
        "",
        "a.example",
        "//a.example/",
        "https://",
        "https:///",
        "http://a.example/",
        "ftp://a.example/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,a",
        "mailto:a@a.example",
        "blob:https://a.example/1",
        "view-source:https://a.example/",
        "https://user@a.example/",
        "https://user:secret@a.example/",
        "https://:secret@a.example/",
        "https://a.example@b.example/",
        "https://a\"b.example/",
        "https://a%22b.example/",
        "https://a'b.example/",
        "https://a&b.example/",
        "https://a.example:80/",
        "https://a.example:8443/",
        "https://a.example:0/",
        "https://a.example:65536/",
        "https://a.example/#",
        "https://a.example/#b",
        "https://a.example/?b#c",
        " https://a.example/",
        "https://a.example/ ",
        "https://a.example/b c",
        "https://a.example/\n",
        "https://a.exa\tmple/",
        "https://a.example/\0",
        "https://b\u{fc}cher.example/",
        "https://a.example/caf\u{e9}",
    ] {
        assert_eq!(WebAddress::new(text), None, "{text:?}");
    }
}

#[test]
fn an_address_is_measured_as_it_came_and_as_it_opens() {
    let long = |length: usize, end: &str| {
        let start = "https://a.example/?";
        let filler = "a".repeat(length - start.len() - end.len());
        WebAddress::new(&format!("{start}{filler}{end}"))
    };
    assert_eq!(long(MAX_ADDRESS, "").unwrap().as_str().len(), MAX_ADDRESS);
    assert_eq!(long(MAX_ADDRESS + 1, ""), None);
    assert_eq!(
        long(MAX_ADDRESS - 2, "'").unwrap().as_str().len(),
        MAX_ADDRESS
    );
    assert_eq!(long(MAX_ADDRESS - 1, "'"), None);
    // This one would open as a short address.
    let steps = "./".repeat(MAX_ADDRESS / 2);
    assert_eq!(WebAddress::new(&format!("https://a.example/{steps}")), None);
}
