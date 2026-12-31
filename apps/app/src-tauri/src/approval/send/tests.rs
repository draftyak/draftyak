use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use draftyak_protocol::{jcs::canonicalize, snapshot::send_window};
use tokio::sync::{mpsc, oneshot};

use super::{
    hub::{Answer, Changes},
    *,
};
use crate::approval::{
    desk::{After, Desk, PANEL_BUSY, PANEL_CHANGED, PANEL_CLOSED},
    snapshot::tests::{Answers, EXPIRES_AT, HUB, OUTBOX, OWNER, RUN, chat, email, scheduling},
};

const DEVICE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
const NOW: u64 = EXPIRES_AT - 60 * 60_000;
const DIGITS: &str = "493817";
const SIGNATURE: [u8; 64] = [7; 64];

const LOST: Failure = Failure {
    code: "HUB_UNANSWERED",
    may_have_applied: true,
};

fn refused(code: &'static str) -> Failure {
    Failure {
        code,
        may_have_applied: false,
    }
}

type Tamper = fn(&mut Value);

struct Script {
    status: Value,
    review: Value,
    parties: Result<Parties, Failure>,
    /// Routes that fail, with what they answer.
    failing: HashMap<&'static str, Failure>,
    /// Routes whose next answer waits until it is let go.
    held: HashMap<&'static str, oneshot::Receiver<()>>,
    /// Happens while the key is in use.
    signing: Option<Box<dyn FnOnce() + Send>>,
    /// The state of the item once an approval has reached the hub.
    approved: &'static str,
    /// Changes the statement, or the challenge around it.
    statement: Tamper,
    challenge: Tamper,
    accepted: Value,
    asked: Vec<(&'static str, String)>,
    signed: Vec<Value>,
}

impl Script {
    fn fail(&mut self, route: &'static str, failure: Failure) {
        self.failing.insert(route, failure);
    }
}

struct FakeHub {
    script: Mutex<Script>,
    now: Arc<AtomicU64>,
    events: Mutex<Option<mpsc::UnboundedReceiver<()>>>,
}

impl FakeHub {
    fn new(review: Value) -> Arc<Self> {
        let script = Script {
            status: Answers::new(&email(), &json!([])).status,
            review,
            parties: Ok(Parties {
                hub: HUB.into(),
                device: DEVICE.into(),
                epoch: 1,
            }),
            failing: HashMap::new(),
            held: HashMap::new(),
            signing: None,
            approved: "APPROVED",
            statement: |_| {},
            challenge: |_| {},
            accepted: json!({"kind": STATEMENT, "id": OUTBOX}),
            asked: Vec::new(),
            signed: Vec::new(),
        };
        Arc::new(Self {
            script: Mutex::new(script),
            now: Arc::new(AtomicU64::new(NOW)),
            events: Mutex::default(),
        })
    }

    fn script(&self) -> MutexGuard<'_, Script> {
        self.script.lock().unwrap()
    }

    fn asked(&self, route: &str) -> usize {
        let script = self.script();
        script.asked.iter().filter(|(own, _)| *own == route).count()
    }

    fn set(&self, now: u64) {
        self.now.store(now, Ordering::SeqCst);
    }

    /// The challenge that the real hub would build for its own copy of the item.
    fn challenge(&self, script: &Script, request: &Value) -> Vec<u8> {
        let iat = self.now.load(Ordering::SeqCst);
        let snapshot = serde_json::from_value(script.review["snapshot"].clone()).unwrap();
        let window = send_window(&snapshot, iat).unwrap();
        let mut statement = json!({
            "v": 1, "hub": HUB, "epoch": 1, "device": DEVICE, "nonce": "AAECAwQFBgcICQoLDA0ODw",
            "iat": iat, "exp": iat + 120_000, "outbox": request["id"],
            "contentHash": script.review["contentHash"], "flagsHash": script.review["flagsHash"],
            "flagsAcked": request["flagsAcked"], "notBefore": window.not_before,
            "deliverBy": window.deliver_by
        });
        (script.statement)(&mut statement);
        let statement = canonicalize(&statement).unwrap();
        let mut challenge = json!({
            "kind": STATEMENT, "id": request["id"],
            "statement": base64url_encode(statement.as_bytes())
        });
        (script.challenge)(&mut challenge);
        serde_json::to_vec(&challenge).unwrap()
    }
}

impl SendHub for FakeHub {
    fn parties(&self) -> Answer<'_, Parties> {
        Box::pin(async { self.script().parties.clone() })
    }

    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<Zeroizing<Vec<u8>>>,
    ) -> Answer<'a, Vec<u8>> {
        Box::pin(async move {
            let body = body.map(|body| String::from_utf8(body.to_vec()).unwrap());
            let sent = body.or(id.map(str::to_owned)).unwrap_or_default();
            let held = {
                let mut script = self.script();
                script.asked.push((route, sent.clone()));
                script.held.remove(route)
            };
            if let Some(held) = held {
                let _ = held.await;
            }
            let mut script = self.script();
            if route == "send-approval"
                && script.failing.get(route).is_none_or(|f| f.may_have_applied)
            {
                script.review["state"] = json!(script.approved);
            }
            if let Some(failure) = script.failing.get(route) {
                return Err(*failure);
            }
            let bytes = |value: &Value| Ok(serde_json::to_vec(value).unwrap());
            match route {
                "status" => bytes(&script.status),
                "send-review" => bytes(&script.review),
                "scheduling" => bytes(&scheduling("sidecar", "running", false)),
                "challenge" => Ok(self.challenge(&script, &serde_json::from_str(&sent).unwrap())),
                "send-approval" => bytes(&script.accepted),
                _ => panic!("DYTEST another route: {route}"),
            }
        })
    }

    fn sign(&self, statement: SendStatement) -> Result<Signed, Failure> {
        let value = serde_json::to_value(&statement).unwrap();
        let mut script = self.script();
        if let Some(failure) = script.failing.get("sign") {
            return Err(*failure);
        }
        script.signed.push(value.clone());
        let signing = script.signing.take();
        drop(script);
        if let Some(signing) = signing {
            signing();
        }
        Ok(Signed {
            statement: canonicalize(&value).unwrap().into_bytes(),
            signature: SIGNATURE,
        })
    }

    fn follow(&self, outbox: &str) -> Box<dyn Changes> {
        assert_eq!(outbox, OUTBOX);
        Box::new(Told(self.events.lock().unwrap().take().unwrap()))
    }
}

struct Told(mpsc::UnboundedReceiver<()>);
impl Changes for Told {
    fn next(&mut self) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            if self.0.recv().await.is_none() {
                std::future::pending().await
            }
        })
    }
}

fn flags() -> Value {
    json!([
        {"code": "EXTERNAL_LINK", "severity": "ack", "detail": "a.example"},
        {"code": "EXTERNAL_LINK", "severity": "ack", "detail": "b.example"},
        {"code": "NEW_RECIPIENT", "severity": "ack", "detail": "recipient\u{202e}@example.test"},
        {"code": "TOOL_CONTEXT_USED", "severity": "info"}
    ])
}

fn plain() -> Value {
    Answers::new(&email(), &json!([])).review
}

fn scheduled_review() -> Value {
    let mut snapshot = email();
    snapshot["schedule"] = json!({
        "kind": "at", "notBefore": 1_793_404_800_000_u64, "zone": "America/New_York",
        "localWallTime": "2026-10-30T20:00-04:00", "latenessSec": 900, "holdIfNewInbound": true
    });
    Answers::new(&snapshot, &json!([])).review
}

async fn panel(hub: &Arc<FakeHub>) -> SendPanel {
    let clock = hub.now.clone();
    let now = Arc::new(move || Clock::new(clock.load(Ordering::SeqCst), Some("America/Chicago")));
    let read = fetch(&**hub, OUTBOX).await;
    SendPanel::new(hub.clone(), OUTBOX.into(), read, now)
}

fn press(action: &str, pin: &str, ticked: &[&str]) -> Press {
    Press {
        action: action.into(),
        typed: [(PIN.to_owned(), Zeroizing::new(pin.to_owned()))].into(),
        checks: ticked.iter().map(|code| ((*code).into(), true)).collect(),
    }
}

async fn approve(panel: &mut SendPanel) -> Value {
    let next = panel.press(press(APPROVE, DIGITS, &[])).await;
    assert!(matches!(next, Next::Again));
    shown(panel)
}

fn shown(panel: &SendPanel) -> Value {
    let form = serde_json::to_value(panel.form()).unwrap();
    assert!(!form.to_string().contains(DIGITS), "the PIN is on show");
    form
}

fn block<'a>(form: &'a Value, kind: &str) -> Vec<&'a Value> {
    let blocks = form["blocks"].as_array().unwrap();
    blocks
        .iter()
        .filter(|block| block["kind"] == kind)
        .collect()
}

#[tokio::test]
async fn an_approval_signs_and_sends_exactly_what_is_on_show_once() {
    let hub = FakeHub::new(Answers::new(&email(), &flags()).review);
    let mut panel = panel(&hub).await;
    let form = shown(&panel);
    assert_eq!(form["title"], "Review new email");
    assert_eq!(block(&form, "review").len(), 1);
    assert_eq!(
        block(&form, "check"),
        [
            &json!({
                "kind": "check", "name": "EXTERNAL_LINK", "required": true, "on": false,
                "label": "I have checked all 2: External link"
            }),
            &json!({
                "kind": "check", "name": "NEW_RECIPIENT", "required": true, "on": false,
                "label": "I have checked this: New recipient",
                "detail": ["recipient", {"mark": "U+202E", "times": 1}, "@example.test"]
            }),
        ]
    );
    assert_eq!(
        form["buttons"],
        json!([{"action": "approve", "label": "Approve", "style": "main", "enabled": true}])
    );
    hub.script().asked.clear();

    let ticked = ["EXTERNAL_LINK", "NEW_RECIPIENT"];
    panel.press(press(APPROVE, DIGITS, &ticked)).await;
    let form = shown(&panel);
    assert_eq!(form["title"], "Approved");
    assert_eq!(form.get("problem"), None);
    assert!(form["buttons"].as_array().unwrap().is_empty());
    let script = hub.script();
    let routes: Vec<_> = script.asked.iter().map(|(route, _)| *route).collect();
    assert_eq!(
        routes,
        [
            "challenge",
            "send-approval",
            "status",
            "send-review",
            "scheduling"
        ]
    );
    assert_eq!(
        serde_json::from_str::<Value>(&script.asked[0].1).unwrap(),
        json!({"kind": STATEMENT, "id": OUTBOX, "flagsAcked": ticked})
    );
    let signed = &script.signed[0];
    assert_eq!(script.signed.len(), 1);
    for (member, value) in [
        ("hub", json!(HUB)),
        ("epoch", json!(1)),
        ("device", json!(DEVICE)),
        ("outbox", json!(OUTBOX)),
        ("contentHash", script.review["contentHash"].clone()),
        ("flagsHash", script.review["flagsHash"].clone()),
        ("flagsAcked", json!(ticked)),
        ("notBefore", json!(null)),
        ("deliverBy", json!(NOW + 900_000)),
    ] {
        assert_eq!(signed[member], value, "{member}");
    }
    assert_eq!(
        serde_json::from_str::<Value>(&script.asked[1].1).unwrap(),
        json!({
            "statement": base64url_encode(canonicalize(signed).unwrap().as_bytes()),
            "signature": base64url_encode(&SIGNATURE), "pin": DIGITS
        })
    );
}

#[tokio::test]
async fn a_challenge_for_anything_else_is_neither_signed_nor_answered() {
    let statements: [Tamper; 13] = [
        |s| s["hub"] = json!("b".repeat(64)),
        |s| s["epoch"] = json!(2),
        |s| s["device"] = json!(RUN),
        |s| s["outbox"] = json!(RUN),
        |s| s["contentHash"] = json!("b".repeat(64)),
        |s| s["flagsHash"] = json!("b".repeat(64)),
        |s| s["flagsAcked"] = json!(["NEW_RECIPIENT"]),
        |s| s["notBefore"] = json!(NOW),
        |s| s["deliverBy"] = json!(NOW + 900_001),
        |s| s["exp"] = json!(NOW + 120_001),
        |s| s["v"] = json!(2),
        |s| s["extra"] = json!(1),
        |s| s["nonce"] = json!("AAEC"),
    ];
    let challenges: [Tamper; 4] = [
        |c| c["id"] = json!(RUN),
        |c| c["kind"] = json!("admin.v1"),
        |c| c["statement"] = json!("e30"),
        |c| c["extra"] = json!(1),
    ];
    let cases = statements
        .into_iter()
        .map(|change| (change, (|_: &mut Value| {}) as Tamper))
        .chain(challenges.map(|change| ((|_: &mut Value| {}) as Tamper, change)));
    let mut seen = 0;
    for (statement, challenge) in cases {
        let hub = FakeHub::new(plain());
        let mut panel = panel(&hub).await;
        hub.script().statement = statement;
        hub.script().challenge = challenge;
        let form = approve(&mut panel).await;
        assert_eq!(
            form["problem"],
            "The hub offered something else to approve than what is shown here. Nothing was \
             approved.",
            "{seen}"
        );
        assert_eq!(hub.asked("send-approval"), 0);
        assert!(hub.script().signed.is_empty());
        assert_eq!(form["buttons"][0]["enabled"], true);
        seen += 1;
    }
    assert_eq!(seen, 17);
}

#[tokio::test]
async fn a_trust_that_changed_since_the_review_signs_nothing() {
    for parties in [
        Parties {
            hub: "b".repeat(64),
            device: DEVICE.into(),
            epoch: 1,
        },
        Parties {
            hub: HUB.into(),
            device: RUN.into(),
            epoch: 1,
        },
        Parties {
            hub: HUB.into(),
            device: DEVICE.into(),
            epoch: 2,
        },
    ] {
        let hub = FakeHub::new(plain());
        let mut panel = panel(&hub).await;
        hub.script().parties = Ok(parties);
        approve(&mut panel).await;
        assert!(hub.script().signed.is_empty());
        assert_eq!(hub.asked("send-approval"), 0);
    }
}

#[tokio::test]
async fn clocks_that_differ_too_much_are_named_and_small_differences_are_not() {
    const MINUTE: u64 = 60_000;
    for (hub_time, taken) in [
        (NOW + 2 * MINUTE, true),
        (NOW - 4 * MINUTE, true),
        (NOW + 2 * MINUTE + 1, false),
        (NOW - 4 * MINUTE - 1, false),
    ] {
        let hub = FakeHub::new(plain());
        hub.set(hub_time);
        let read = fetch(&*hub, OUTBOX).await;
        let now = Arc::new(|| Clock::new(NOW, None));
        let mut panel = SendPanel::new(hub.clone(), OUTBOX.into(), read, now);
        let form = approve(&mut panel).await;
        assert_eq!(hub.asked("send-approval"), usize::from(taken), "{hub_time}");
        let clock = "This computer's clock and the hub's differ by more than two minutes.";
        let named = form["problem"]
            .as_str()
            .is_some_and(|text| text.starts_with(clock));
        assert_eq!(named, !taken);
    }
}

#[tokio::test]
async fn wrong_pins_are_counted_down_and_a_lock_keeps_its_first_end() {
    let hub = FakeHub::new(plain());
    let mut panel = panel(&hub).await;
    hub.script()
        .failing
        .insert("send-approval", refused("PIN_INVALID"));
    for tries in [
        "4 more tries",
        "3 more tries",
        "2 more tries",
        "1 more try",
        "1 more try",
    ] {
        let form = approve(&mut panel).await;
        assert_eq!(
            form["problem"],
            format!(
                "The PIN is wrong. At most {tries} before the hub locks it for 15 minutes. \
                 Nothing was approved."
            )
        );
        assert_eq!(block(&form, "secret").len(), 1);
    }
    hub.script()
        .failing
        .insert("send-approval", refused("PIN_LOCKED"));
    let locked = "Too many wrong PINs. The hub takes no PIN until Sunday 18 October 2026, 11:17 \
                  (UTC-05:00, America/Chicago) at the latest. Nothing was approved.";
    assert_eq!(approve(&mut panel).await["problem"], locked);
    hub.set(NOW + 10 * 60_000);
    assert_eq!(approve(&mut panel).await["problem"], locked);
    // After the lock, the count starts again.
    hub.script()
        .failing
        .insert("send-approval", refused("PIN_INVALID"));
    let form = approve(&mut panel).await;
    assert!(form["problem"].as_str().unwrap().contains("4 more tries"));
    hub.script().failing.clear();
    assert_eq!(approve(&mut panel).await["title"], "Approved");
}

#[tokio::test]
async fn every_refusal_is_explained_and_nothing_goes_out_again_by_itself() {
    for (route, code, text) in [
        (
            "challenge",
            "HUB_UNREACHABLE",
            "The hub didn't answer. Try again.",
        ),
        (
            "challenge",
            "STALE",
            "The hub no longer takes an approval for this message as it is shown here. Submit the \
             message again.",
        ),
        (
            "send-approval",
            "CHALLENGE_INVALID",
            "The approval took too long, so the hub didn't take it. Try again.",
        ),
        (
            "send-approval",
            "STALE",
            "The hub no longer takes an approval for this message as it is shown here. Submit the \
             message again.",
        ),
        (
            "send-approval",
            "ACK_REQUIRED",
            "The hub asks for other acknowledgements than the ones shown here.",
        ),
        (
            "send-approval",
            "NOT_FOUND",
            "The hub no longer has this message.",
        ),
        (
            "send-approval",
            "DRAFT_LOCKED",
            "Another send of this draft is already approved or under way.",
        ),
        (
            "send-approval",
            "POLICY_DENIED",
            "The hub's policy doesn't allow this send.",
        ),
        (
            "send-approval",
            "SCHEDULE_LIMIT",
            "This account already has 100 scheduled messages, and the hub takes no more.",
        ),
        (
            "challenge",
            "SCHEDULING_UNAVAILABLE",
            "The hub can't work with time zones, so it takes no scheduled message.",
        ),
        (
            "send-approval",
            "SIGNATURE_INVALID",
            "The hub didn't accept this device's signature.",
        ),
        (
            "send-approval",
            "TOO_LARGE",
            "The approval couldn't be made (TOO_LARGE).",
        ),
        (
            "sign",
            "HUB_TRUST_CHANGED",
            "This device's pairing with the hub changed.",
        ),
        (
            "sign",
            "STATEMENT_OTHER_HUB",
            "The approval couldn't be made (STATEMENT_OTHER_HUB).",
        ),
    ] {
        let hub = FakeHub::new(plain());
        let mut panel = panel(&hub).await;
        hub.script().failing.insert(route, refused(code));
        let form = approve(&mut panel).await;
        assert_eq!(
            form["problem"],
            format!("{text} Nothing was approved."),
            "{code}"
        );
        assert_eq!(form["title"], "Review new email", "{code}");
        assert_eq!(hub.asked("challenge"), 1, "{code}");
        assert!(hub.asked("send-approval") <= 1, "{code}");
        // The next press asks for a challenge of its own.
        hub.script().failing.clear();
        assert_eq!(approve(&mut panel).await["title"], "Approved", "{code}");
        assert_eq!(hub.asked("challenge"), 2, "{code}");
    }
}

#[tokio::test]
async fn nobody_is_asked_to_submit_a_message_again_whose_state_is_unknown() {
    let hub = FakeHub::new(plain());
    let mut panel = panel(&hub).await;
    // It may have been approved elsewhere, and then another one would be sent as well.
    hub.script().fail("challenge", refused("STALE"));
    hub.script().fail("status", refused("UNAVAILABLE"));
    assert_eq!(
        approve(&mut panel).await["problem"],
        "At the hub, the message is no longer in the state that was shown here. Nothing was \
         approved."
    );
    hub.script().failing.remove("status");
    assert_eq!(
        approve(&mut panel).await["problem"],
        "The hub no longer takes an approval for this message as it is shown here. Submit the \
         message again. Nothing was approved."
    );
}

#[tokio::test]
async fn a_revoked_device_learns_so_and_can_approve_nothing_more() {
    for route in ["challenge", "send-approval"] {
        let hub = FakeHub::new(plain());
        let mut panel = panel(&hub).await;
        hub.script().failing.insert(route, refused("FORBIDDEN"));
        let form = approve(&mut panel).await;
        assert_eq!(form["title"], "This message can't be shown");
        assert_eq!(
            form["problem"],
            "The hub doesn't take approvals from this device any more. It may have been revoked. \
             Nothing was approved."
        );
        assert!(block(&form, "review").is_empty() && block(&form, "secret").is_empty());
        assert_eq!(form["buttons"][0]["action"], LOOK);
        let asked = hub.asked("challenge");
        panel.press(press(APPROVE, DIGITS, &[])).await;
        assert_eq!(hub.asked("challenge"), asked);
    }
}

#[tokio::test]
async fn after_a_lost_answer_the_hub_is_asked_and_nothing_is_sent_twice() {
    // The hub had it, and says so.
    let hub = FakeHub::new(plain());
    let mut panel = panel(&hub).await;
    hub.script().failing.insert("send-approval", LOST);
    let form = approve(&mut panel).await;
    assert_eq!(form["title"], "Approved");
    assert_eq!(hub.asked("send-approval"), 1);

    // The hub can't be asked either. Only looking is offered, until it answers.
    let hub = FakeHub::new(plain());
    let mut lost = self::panel(&hub).await;
    hub.script().failing.insert("send-approval", LOST);
    hub.script().failing.insert("send-review", LOST);
    let form = approve(&mut lost).await;
    assert_eq!(form["title"], "The hub's answer is missing");
    assert_eq!(form["buttons"].as_array().unwrap().len(), 1);
    assert_eq!(form["buttons"][0]["action"], LOOK);
    lost.press(press(APPROVE, DIGITS, &[])).await;
    lost.press(press(LOOK, "", &[])).await;
    assert_eq!(shown(&lost)["title"], "The hub's answer is missing");
    hub.script().failing.clear();
    lost.press(press(LOOK, "", &[])).await;
    assert_eq!(shown(&lost)["title"], "Approved");
    assert_eq!(hub.asked("send-approval"), 1);

    // The hub never had it.
    for (users, text) in [
        (json!([OWNER]), "You can approve it again."),
        (json!([OWNER, RUN]), "Yours may be recorded already."),
    ] {
        let hub = FakeHub::new(plain());
        let mut panel = self::panel(&hub).await;
        hub.script().review["requiredUsers"] = users;
        hub.script().approved = "PENDING_APPROVAL";
        hub.script().failing.insert("send-approval", LOST);
        let form = approve(&mut panel).await;
        assert_eq!(form["title"], "Review new email");
        let notice = block(&form, "notice")[0]["text"].as_str().unwrap();
        assert!(notice.ends_with(text), "{form}");
        assert_eq!(hub.asked("send-approval"), 1);
    }

    // An answer about something else says nothing about this approval.
    let hub = FakeHub::new(plain());
    let mut other = self::panel(&hub).await;
    hub.script().accepted = json!({"kind": STATEMENT, "id": RUN});
    hub.script().failing.insert("send-review", LOST);
    assert_eq!(
        approve(&mut other).await["title"],
        "The hub's answer is missing"
    );
}

/// A panel whose approval went out without an answer, while the hub still says that it waits.
async fn lost(review: Value) -> (Arc<FakeHub>, SendPanel) {
    let hub = FakeHub::new(review);
    let mut panel = panel(&hub).await;
    hub.script().approved = PENDING;
    hub.script().fail("send-approval", LOST);
    let ticked = ["EXTERNAL_LINK", "NEW_RECIPIENT"];
    panel.press(press(APPROVE, DIGITS, &ticked)).await;
    assert_eq!(shown(&panel)["title"], "Review new email");
    hub.script().failing.clear();
    (hub, panel)
}

#[tokio::test]
async fn what_the_hub_took_without_an_answer_is_never_denied() {
    const WAITS: &str = "The hub's answer to an approval was lost, and the message still waits for \
                         approval.";
    let again = format!("{WAITS} You can approve it again.");
    // The first approval was still under way and counts, so the second one is too late.
    let (hub, mut panel) = lost(plain()).await;
    hub.script().fail("challenge", refused("STALE"));
    hub.script().review["state"] = json!("APPROVED");
    let form = approve(&mut panel).await;
    assert_eq!(
        (&form["title"], form.get("problem")),
        (&json!("Approved"), None)
    );
    assert_eq!(hub.asked("send-approval"), 1);

    // An event says so before the second press.
    let (_, mut panel) = lost(plain()).await;
    let mut sent = plain();
    sent["state"] = json!("SENT");
    assert!(news(&mut panel, &sent));
    assert_eq!(shown(&panel)["title"], "Sent");

    // A second try that fails says nothing about the first, and never asks for a second message.
    for (code, problem) in [
        (
            "PIN_INVALID",
            "The PIN is wrong. At most 4 more tries before the hub locks it for 15 minutes.",
        ),
        (
            "STALE",
            "The hub no longer takes an approval for this message as it is shown here.",
        ),
    ] {
        let (hub, mut panel) = lost(plain()).await;
        assert_eq!(block(&shown(&panel), "notice")[0]["text"], again);
        hub.script().fail("send-approval", refused(code));
        let form = approve(&mut panel).await;
        assert_eq!(form["problem"], problem);
        assert_eq!(block(&form, "notice")[0]["text"], WAITS);
    }

    // Neither an item that is gone nor a right that was taken away hides it.
    let revoked = "The hub doesn't take approvals from this device any more. It may have been \
                   revoked.";
    for (action, route, code, refusal, problem) in [
        (LOOK, "send-review", "NOT_FOUND", Refusal::NotFound, None),
        (
            APPROVE,
            "challenge",
            "FORBIDDEN",
            Refusal::NotPermitted,
            Some(revoked),
        ),
    ] {
        let (hub, mut panel) = lost(plain()).await;
        hub.script().fail(route, refused(code));
        panel.press(press(action, DIGITS, &[])).await;
        let form = shown(&panel);
        assert_eq!(form["title"], "The hub's answer is missing");
        let notices = block(&form, "notice");
        assert!(
            notices[0]["text"]
                .as_str()
                .unwrap()
                .starts_with("The hub may have taken")
        );
        assert_eq!(notices[1]["text"], refusal.explanation());
        assert_eq!(block(&form, "text")[0]["text"], refusal.code());
        assert_eq!(block(&form, "facts")[0]["facts"][0]["label"], "Subject");
        assert_eq!(
            form.get("problem"),
            problem.map(|text| json!(text)).as_ref()
        );
        assert_eq!(form["buttons"].as_array().unwrap().len(), 1);
        hub.script().failing.clear();
        panel.press(press(LOOK, "", &[])).await;
        let form = shown(&panel);
        assert_eq!(block(&form, "notice")[0]["text"], again);
        assert_eq!(form.get("problem"), None);
    }

    // Another message under the same ID has to be read and ticked anew.
    let (hub, mut panel) = lost(Answers::new(&email(), &flags()).review).await;
    assert_eq!(block(&shown(&panel), "check")[0]["on"], true);
    hub.script().fail("send-review", refused("NOT_FOUND"));
    panel.press(press(LOOK, "", &[])).await;
    let mut other = email();
    other["body"]["text"] = json!("Something else\n");
    hub.script().failing.clear();
    hub.script().review = Answers::new(&other, &flags()).review;
    panel.press(press(LOOK, "", &[])).await;
    let form = shown(&panel);
    assert_eq!(block(&form, "check")[0]["on"], false);
    assert_eq!(block(&form, "notice")[0]["text"], again);
    assert_eq!(
        block(&form, "notice")[1]["text"],
        "This message was changed while it was open. Read it again before you approve it."
    );
}

fn desk(panel: SendPanel) -> (Desk, u64, Clock) {
    let desk = Desk::default();
    let serial = desk.open(Box::new(panel));
    (desk, serial, Clock::new(NOW, None))
}

async fn within(what: &str, holds: impl Fn() -> bool) {
    for _ in 0..1000 {
        if holds() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("{what}");
}

#[tokio::test]
async fn two_presses_on_one_form_make_one_approval() {
    let hub = FakeHub::new(plain());
    let (desk, serial, clock) = desk(panel(&hub).await);
    let (release, held) = oneshot::channel();
    hub.script().held.insert("challenge", held);
    let take = || desk.press(serial, press(APPROVE, DIGITS, &[]), &clock);
    let first = tokio::spawn(take().unwrap().run());
    within("the first press asks", || hub.asked("challenge") == 1).await;
    assert_eq!(take().err(), Some(PANEL_BUSY));
    release.send(()).unwrap();
    assert_eq!(first.await.unwrap(), Ok(After::Stay));
    assert_eq!(take().err(), Some(PANEL_CHANGED));
    assert_eq!(desk.shown().unwrap().1.title, "Approved");
    assert_eq!((hub.asked("challenge"), hub.asked("send-approval")), (1, 1));
    assert_eq!(hub.script().signed.len(), 1);
}

#[tokio::test]
async fn a_window_that_closed_or_shows_another_matter_signs_and_sends_nothing_more() {
    type End = fn(&Desk, u64, SendPanel);
    let ends: [End; 4] = [
        |desk, serial, _| desk.close(serial).unwrap(),
        |desk, _, _| desk.leave(1),
        |desk, _, _| {
            desk.clear();
        },
        |desk, _, other| {
            desk.open(Box::new(other));
        },
    ];
    for end in ends {
        // Whether it ends before or after the signature, no request follows.
        for (route, signed) in [("challenge", 0), ("send-approval", 1)] {
            let hub = FakeHub::new(plain());
            let other = panel(&FakeHub::new(json!({}))).await;
            let (desk, serial, clock) = desk(panel(&hub).await);
            assert_eq!(desk.enter(), 1);
            hub.script().asked.clear();
            let (release, held) = oneshot::channel();
            hub.script().held.insert(route, held);
            let press = desk.press(serial, press(APPROVE, DIGITS, &[]), &clock);
            let running = tokio::spawn(press.unwrap().run());
            within("the press asks", || hub.asked(route) == 1).await;
            let asked = hub.script().asked.len();
            end(&desk, serial, other);
            let _ = release.send(());
            assert_eq!(running.await.unwrap(), Err(PANEL_CLOSED), "{route}");
            assert_eq!(hub.script().asked.len(), asked, "{route}");
            assert_eq!(hub.script().signed.len(), signed, "{route}");
            let title = desk.shown().map(|(_, form)| form.title);
            assert!(matches!(title, None | Some("This message can't be shown")));
        }
    }
}

#[tokio::test]
async fn a_window_that_closed_while_the_key_was_in_use_sends_nothing() {
    let hub = FakeHub::new(plain());
    let (desk, serial, clock) = desk(panel(&hub).await);
    let window = desk.clone();
    hub.script().signing = Some(Box::new(move || window.close(serial).unwrap()));
    let press = desk.press(serial, press(APPROVE, DIGITS, &[]), &clock);
    assert_eq!(press.unwrap().run().await, Err(PANEL_CLOSED));
    assert_eq!(hub.script().signed.len(), 1);
    assert_eq!(hub.asked("send-approval"), 0);
}

#[tokio::test]
async fn an_approval_needs_every_box_a_whole_pin_and_a_request_that_still_runs() {
    let hub = FakeHub::new(Answers::new(&email(), &flags()).review);
    let mut panel = panel(&hub).await;
    hub.script().asked.clear();
    let all = ["EXTERNAL_LINK", "NEW_RECIPIENT"];
    panel.press(press(APPROVE, DIGITS, &all[..1])).await;
    let form = shown(&panel);
    assert_eq!(form["problem"], "Tick every box first.");
    assert_eq!(block(&form, "check")[0]["on"], true);
    assert_eq!(block(&form, "check")[1]["on"], false);
    let long = "1".repeat(65);
    for pin in ["", "12345", "12345a", long.as_str()] {
        panel.press(press(APPROVE, pin, &all)).await;
        assert_eq!(
            shown(&panel)["problem"],
            "Enter your PIN. It has at least 6 digits."
        );
    }
    hub.set(EXPIRES_AT);
    panel.press(press(APPROVE, DIGITS, &all)).await;
    let form = shown(&panel);
    assert_eq!(
        form["problem"],
        "This request for approval has ended. Submit the message again. Nothing was approved."
    );
    assert_eq!(form["buttons"][0]["enabled"], false);
    assert!(block(&form, "secret").is_empty() && block(&form, "check").is_empty());
    assert!(hub.script().asked.is_empty());
}

#[tokio::test]
async fn a_scheduled_send_shows_its_exact_time_before_and_after_the_approval() {
    let hub = FakeHub::new(scheduled_review());
    let mut panel = panel(&hub).await;
    let time = |label: &str| {
        json!({
            "label": label, "value": ["Friday 30 October 2026, 20:00"],
            "note": "UTC-04:00, America/New_York"
        })
    };
    let form = shown(&panel);
    assert_eq!(form["buttons"][0]["label"], "Approve and schedule");
    assert_eq!(
        block(&form, "facts")[0]["facts"][0],
        time("It will be sent")
    );
    hub.script().approved = "SCHEDULED";
    let form = approve(&mut panel).await;
    assert_eq!(form["title"], "Approved and scheduled");
    assert_eq!(block(&form, "facts")[0]["facts"][0], time("Send time"));
    let signed = &hub.script().signed[0];
    assert_eq!(signed["notBefore"], json!(1_793_404_800_000_u64));
    assert_eq!(signed["deliverBy"], json!(1_793_405_700_000_u64));
}

#[tokio::test]
async fn what_became_of_an_approval_is_said_in_the_hubs_own_terms() {
    for (state, title) in [
        ("PENDING_APPROVAL", "Approval recorded"),
        ("APPROVED", "Approved"),
        ("SENDING", "Approved"),
        ("RETRY_WAIT", "Approved"),
        ("SENT", "Sent"),
        ("UNKNOWN", "Send outcome unknown"),
        ("CANCELLED", "Not sent"),
    ] {
        let hub = FakeHub::new(Answers::new(&chat(), &json!([])).review);
        let mut panel = panel(&hub).await;
        hub.script().approved = state;
        let form = approve(&mut panel).await;
        assert_eq!(form["title"], title, "{state}");
        assert!(block(&form, "secret").is_empty());
        assert_eq!(
            block(&form, "facts")[0]["facts"][0]["value"],
            json!(["general"])
        );
    }
    // The hub waits a moment, and until then the owner can take it back.
    let hub = FakeHub::new(plain());
    let mut waits = panel(&hub).await;
    let form = approve(&mut waits).await;
    let words = block(&form, "notice")[0]["text"].as_str().unwrap();
    assert!(words.contains("in a few seconds"), "{words}");
    assert!(words.contains("take it back"), "{words}");

    // The hub took it, but can't be asked what became of it.
    let hub = FakeHub::new(plain());
    let mut panel = panel(&hub).await;
    hub.script().failing.insert("status", LOST);
    let form = approve(&mut panel).await;
    assert_eq!(form["title"], "Approved");
    assert_eq!(form["buttons"][0]["action"], LOOK);
    hub.script().failing.clear();
    hub.script().review["state"] = json!("SENT");
    panel.press(press(LOOK, "", &[])).await;
    assert_eq!(shown(&panel)["title"], "Sent");
}

fn news(panel: &mut SendPanel, answers: &Value) -> bool {
    let mut read = Answers::new(&email(), &json!([]));
    read.review = answers.clone();
    let number = panel.news.begin();
    panel.news.put(number, read.check());
    matches!(panel.refresh(), Some(Next::Again))
}

#[tokio::test]
async fn a_changed_review_replaces_the_page_and_unticks_its_boxes() {
    let hub = FakeHub::new(Answers::new(&email(), &flags()).review);
    let mut panel = panel(&hub).await;
    panel
        .press(press(APPROVE, "", &["EXTERNAL_LINK", "NEW_RECIPIENT"]))
        .await;
    assert_eq!(block(&shown(&panel), "check")[0]["on"], true);
    assert!(panel.refresh().is_none());
    let same = hub.script().review.clone();
    assert!(!news(&mut panel, &same));

    let mut changed = email();
    changed["body"]["text"] = json!("Something else\n");
    assert!(news(&mut panel, &Answers::new(&changed, &flags()).review));
    let form = shown(&panel);
    assert_eq!(
        block(&form, "notice")[0]["text"],
        "This message was changed while it was open. Read it again before you approve it."
    );
    assert_eq!(
        block(&form, "review")[0]["view"]["message"]["text"],
        json!(["Something else\n"])
    );
    assert_eq!(block(&form, "check")[0]["on"], false);
    assert_eq!(form.get("problem"), None);

    // What the hub has now isn't what is on show any more, so its challenge is refused.
    let ticked = ["EXTERNAL_LINK", "NEW_RECIPIENT"];
    panel.press(press(APPROVE, DIGITS, &ticked)).await;
    assert!(hub.script().signed.is_empty());

    let mut ended = Answers::new(&email(), &flags()).review;
    ended["state"] = json!("SUPERSEDED");
    assert!(news(&mut panel, &ended));
    let form = shown(&panel);
    assert_eq!(form["buttons"][0]["enabled"], false);
    assert!(block(&form, "secret").is_empty());
}

#[tokio::test]
async fn a_message_that_comes_back_has_to_be_ticked_again() {
    let hub = FakeHub::new(Answers::new(&email(), &flags()).review);
    let mut panel = panel(&hub).await;
    let ticked = ["EXTERNAL_LINK", "NEW_RECIPIENT"];
    panel.press(press(APPROVE, "", &ticked)).await;
    assert_eq!(block(&shown(&panel), "check")[0]["on"], true);
    let number = panel.news.begin();
    panel.news.put(number, Err(Refusal::NotFound));
    assert!(panel.refresh().is_some());
    assert_eq!(shown(&panel)["title"], "This message can't be shown");

    let mut other = email();
    other["body"]["text"] = json!("Something else\n");
    assert!(news(&mut panel, &Answers::new(&other, &flags()).review));
    let form = shown(&panel);
    assert_eq!(
        block(&form, "review")[0]["view"]["message"]["text"],
        json!(["Something else\n"])
    );
    assert_eq!(block(&form, "check")[0]["on"], false);
    assert_eq!(block(&form, "check")[1]["on"], false);
}

#[tokio::test]
async fn an_older_or_failed_reading_never_replaces_what_is_on_show() {
    let hub = FakeHub::new(plain());
    let mut panel = panel(&hub).await;
    let early = panel.news.begin();
    let form = approve(&mut panel).await;
    assert_eq!(form["title"], "Approved");
    // It began before the approval, and still says that the message waits for one.
    let earlier = Answers::new(&email(), &json!([])).check();
    panel.news.put(early, earlier);
    assert!(panel.refresh().is_none());
    let number = panel.news.begin();
    panel.news.put(number, Err(Refusal::ContentMismatch));
    assert!(panel.refresh().is_none());
    assert_eq!(shown(&panel)["title"], "Approved");

    let mut open = self::panel(&FakeHub::new(plain())).await;
    let number = open.news.begin();
    open.news.put(number, Err(Refusal::Unavailable));
    assert!(open.refresh().is_none());
    let number = open.news.begin();
    open.news.put(number, Err(Refusal::ContentMismatch));
    assert!(open.refresh().is_some());
    let form = shown(&open);
    assert_eq!(form["title"], "This message can't be shown");
    assert_eq!(block(&form, "text")[0]["text"], "REVIEW_CONTENT_MISMATCH");
}

#[tokio::test]
async fn an_item_that_cannot_be_read_is_refused_and_can_be_looked_at_again() {
    type Spoil = fn(&mut Script);
    let cases: [(Spoil, Refusal); 11] = [
        (
            |s| s.parties = Err(refused("HUB_UNREACHABLE")),
            Refusal::Unavailable,
        ),
        (
            |s| s.parties = Err(refused("HUB_IDENTITY_MISMATCH")),
            Refusal::HubMismatch,
        ),
        (
            |s| s.parties.as_mut().unwrap().hub = "b".repeat(64),
            Refusal::HubMismatch,
        ),
        (
            |s| s.fail("status", refused("FORBIDDEN")),
            Refusal::NotPermitted,
        ),
        (
            |s| s.parties = Err(refused("HUB_NOT_PAIRED")),
            Refusal::NotPermitted,
        ),
        (
            |s| s.parties = Err(refused("HUB_ANSWER_INVALID")),
            Refusal::StatusInvalid,
        ),
        (
            |s| s.fail("status", refused("HUB_ANSWER_INVALID")),
            Refusal::StatusInvalid,
        ),
        (
            |s| s.fail("send-review", refused("HUB_ANSWER_INVALID")),
            Refusal::Invalid,
        ),
        (
            |s| s.fail("send-review", refused("NOT_FOUND")),
            Refusal::NotFound,
        ),
        (
            |s| s.review["contentHash"] = json!(HUB),
            Refusal::ContentMismatch,
        ),
        (
            |s| {
                let other = "01JAZ3W3B6Q8M2V0G5T9K4X7RK";
                let mut snapshot = email();
                snapshot["outbox"] = json!(other);
                s.review = Answers::new(&snapshot, &json!([])).review;
                s.review["id"] = json!(other);
            },
            Refusal::ItemMismatch,
        ),
    ];
    for (spoil, refusal) in cases {
        let hub = FakeHub::new(plain());
        let whole = hub.script().review.clone();
        spoil(&mut hub.script());
        let mut panel = panel(&hub).await;
        assert_eq!(panel.refusal(), Some(refusal));
        let form = shown(&panel);
        assert_eq!(block(&form, "notice")[0]["text"], refusal.explanation());
        assert_eq!(block(&form, "text")[0]["text"], refusal.code());
        assert!(block(&form, "review").is_empty() && block(&form, "secret").is_empty());
        {
            let mut script = hub.script();
            script.failing.clear();
            script.review = whole;
            script.parties = FakeHub::new(plain()).script().parties.clone();
        }
        panel.press(press(LOOK, "", &[])).await;
        assert_eq!(shown(&panel)["title"], "Review new email");
        assert_eq!(panel.refusal(), None);
    }
}

#[tokio::test]
async fn the_item_is_read_again_after_each_event_until_the_panel_closes() {
    let hub = FakeHub::new(plain());
    let (sender, events) = mpsc::unbounded_channel();
    *hub.events.lock().unwrap() = Some(events);
    let mut panel = panel(&hub).await;
    let (told, mut heard) = mpsc::unbounded_channel();
    let following = tokio::spawn(panel.follow(move || told.send(()).unwrap()));
    sender.send(()).unwrap();
    heard.recv().await.unwrap();
    assert!(panel.refresh().is_none());
    hub.script().review["state"] = json!("CANCELLED");
    sender.send(()).unwrap();
    heard.recv().await.unwrap();
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    assert_eq!(
        block(&shown(&panel), "notice")[0]["text"],
        "This message's state changed while it was open."
    );
    let asked = hub.asked("send-review");
    panel.closed();
    let ended = tokio::time::timeout(Duration::from_secs(5), following).await;
    ended.unwrap().unwrap();
    let _ = sender.send(());
    assert_eq!(hub.asked("send-review"), asked);
}
