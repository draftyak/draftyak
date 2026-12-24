use draftyak_protocol::{
    flags::{FlagCode, Severity},
    hash::jcs_sha256,
    hub_runtime::{HubMode, SchedulerState},
    snapshot::fingerprint,
};
use serde_json::{Value, json};

use super::{
    Fetched, Refusal, Review,
    revisions::{History, MAX_REVISIONS, MAX_REVISIONS_BYTES},
};

pub(crate) const HUB: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub(crate) const OUTBOX: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
pub(crate) const DRAFT: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RE";
pub(crate) const OWNER: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RF";
pub(crate) const RUN: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RG";
pub(crate) const EXPIRES_AT: u64 = 1_792_342_920_000;

pub(crate) fn email() -> Value {
    json!({
        "v": 1, "hub": HUB, "epoch": 1, "outbox": OUTBOX,
        "account": "01JAZ3W3B6Q8M2V0G5T9K4X7RD", "conversation": null, "kind": "email",
        "email": {
            "from": "owner@example.test", "to": ["recipient@example.test"], "cc": [], "bcc": [],
            "subject": "A frozen reply", "references": []
        },
        "body": {"text": "Hello,\n\nSee you there.\n", "footer": "\nSent with DraftYak"},
        "attachments": [], "schedule": {"kind": "now"},
        "source": {"draft": DRAFT, "rev": 1, "authors": [{"kind": "owner", "id": OWNER}]}
    })
}

pub(crate) fn chat() -> Value {
    let mut snapshot = email();
    snapshot.as_object_mut().unwrap().remove("email");
    snapshot["kind"] = json!("chat");
    snapshot["conversation"] = json!("01JAZ3W3B6Q8M2V0G5T9K4X7RH");
    snapshot["chat"] = json!({
        "channelId": "C024BE91L", "channelName": "general", "channelType": "public",
        "external": false, "shared": false, "memberCount": 12, "broadcast": false
    });
    snapshot
}

pub(crate) fn review(snapshot: &Value, flags: &Value) -> Value {
    let mut sorted = flags.as_array().unwrap().clone();
    sorted.sort_by_key(|flag| {
        let detail = flag["detail"].as_str().unwrap_or_default();
        (
            flag["code"].as_str().unwrap_or_default().to_owned(),
            detail.encode_utf16().collect::<Vec<_>>(),
        )
    });
    json!({
        "id": OUTBOX, "snapshot": snapshot, "contentHash": jcs_sha256(snapshot).unwrap(),
        "flags": flags, "flagsHash": jcs_sha256(&sorted).unwrap(), "state": "PENDING_APPROVAL",
        "stateReason": null, "requiredUsers": [OWNER], "expiresAt": EXPIRES_AT
    })
}

pub(crate) fn status() -> Value {
    json!({
        "deviceId": "01JAZ3W3B6Q8M2V0G5T9K4X7RJ", "epoch": 1, "confirmed": true,
        "capabilities": ["read", "draft", "organize", "approve", "admin"], "testUpstreams": false
    })
}

pub(crate) fn scheduling(mode: &str, scheduler: &str, paused: bool) -> Value {
    json!({"mode": mode, "scheduler": scheduler, "syncPaused": paused})
}

/// One saved revision with a correct hash; `author` is a draft author kind.
pub(crate) fn revision(rev: u64, author: &str, content: &Value) -> Value {
    json!({
        "draftId": DRAFT, "rev": rev,
        "author": {"kind": author, "id": if author == "owner" { OWNER } else { RUN }},
        "content": content, "contentSha256": jcs_sha256(content).unwrap(), "flags": [],
        "createdAt": 1_792_000_000_000_u64 + rev * 60_000
    })
}

pub(crate) fn email_content(to: &[&str], subject: &str, body: &str) -> Value {
    json!({
        "channel": "email", "to": to, "cc": [], "bcc": [], "subject": subject, "body": body,
        "attachments": []
    })
}

fn frozen_body() -> &'static str {
    "Hello,\n\nSee you there.\n"
}

/// The draft content `email()` freezes.
fn frozen_content() -> Value {
    email_content(&["recipient@example.test"], "A frozen reply", frozen_body())
}

pub(crate) struct Answers {
    pub status: Value,
    pub review: Value,
    pub scheduling: Option<Value>,
    pub revisions: Option<Value>,
}

impl Answers {
    pub fn new(snapshot: &Value, flags: &Value) -> Self {
        Self {
            status: status(),
            review: review(snapshot, flags),
            scheduling: Some(scheduling("sidecar", "running", false)),
            revisions: None,
        }
    }

    pub fn check(&self) -> Result<Review, Refusal> {
        let bytes = |value: &Value| serde_json::to_vec(value).unwrap();
        Review::check(
            OUTBOX,
            HUB,
            &Fetched {
                status: &bytes(&self.status),
                review: &bytes(&self.review),
                scheduling: self.scheduling.as_ref().map(bytes).as_deref(),
                revisions: self.revisions.as_ref().map(bytes).as_deref(),
            },
        )
    }
}

fn answers() -> Answers {
    Answers::new(&email(), &json!([]))
}

fn refusal(answers: &Answers) -> Option<Refusal> {
    answers.check().err()
}

fn vectors(text: &str) -> Vec<Value> {
    serde_json::from_str::<Value>(text).unwrap()["cases"]
        .as_array()
        .unwrap()
        .clone()
}

#[test]
fn every_shared_snapshot_is_shown_exactly_or_refused() {
    let (mut shown, mut unsupported, mut unknown_zone, mut invalid) = (0, 0, 0, 0);
    for case in vectors(include_str!(
        "../../../../../../spec/vectors/snapshot/snapshots.json"
    )) {
        let id = &case["id"];
        let mut answers = answers();
        answers.review["snapshot"] = case["snapshot"].clone();
        if case.get("error").is_some() {
            assert_eq!(refusal(&answers), Some(Refusal::Invalid), "{id}");
            invalid += 1;
            continue;
        }
        answers.review["contentHash"] = case["contentHash"].clone();
        answers.status["epoch"] = case["snapshot"]["epoch"].clone();
        let legacy = case["snapshot"]["chat"].is_object()
            && case["snapshot"]["chat"].get("shared").is_none();
        match answers.check() {
            Ok(review) => {
                assert_eq!(review.content_hash(), case["contentHash"], "{id}");
                assert_eq!(fingerprint(review.snapshot()).unwrap(), case["fingerprint"]);
                assert!(!legacy && review.snapshot().render().is_none(), "{id}");
                shown += 1;
            }
            Err(Refusal::Unsupported) => {
                assert!(legacy || case["snapshot"].get("render").is_some(), "{id}");
                unsupported += 1;
            }
            Err(Refusal::TimeUnsupported) => {
                assert_eq!(id, "shared-zone-64-syntax-only");
                unknown_zone += 1;
            }
            Err(other) => panic!("{id}: {other}"),
        }
    }
    assert_eq!(
        (shown, unsupported, unknown_zone, invalid),
        (34, 17, 1, 108)
    );
}

#[test]
fn every_shared_send_review_case_keeps_its_verdict() {
    let mut seen = 0;
    for case in vectors(include_str!(
        "../../../../../../spec/vectors/device-api/cases.json"
    ))
    .iter()
    .filter(|case| case["schema"] == "SendReview")
    {
        let mut answers = answers();
        answers.review = case["value"].clone();
        let refused = refusal(&answers);
        if case["valid"] == true {
            assert!(
                matches!(refused, None | Some(Refusal::Unsupported)),
                "{}",
                case["id"]
            );
        } else {
            assert!(refused.is_some(), "{}", case["id"]);
        }
        seen += 1;
    }
    assert_eq!(seen, 12);
}

#[test]
fn a_changed_operation_never_matches_its_hash() {
    let changes: [fn(&mut Value); 12] = [
        |s| s["email"]["to"] = json!(["attacker@example.test"]),
        |s| s["email"]["cc"] = json!(["attacker@example.test"]),
        |s| s["email"]["bcc"] = json!(["attacker@example.test"]),
        |s| s["email"]["from"] = json!("other@example.test"),
        |s| s["email"]["subject"] = json!("A frozen reply "),
        |s| s["email"]["threadId"] = json!("18f00d"),
        |s| s["body"]["text"] = json!("Hello,\n\nSee you there.\u{200b}\n"),
        |s| s["body"]["footer"] = json!(""),
        |s| s["account"] = json!("01JAZ3W3B6Q8M2V0G5T9K4X7RK"),
        |s| s["source"]["rev"] = json!(2),
        |s| {
            s["attachments"] = json!([{
                "filename": "a.pdf", "contentType": "application/pdf", "size": 1,
                "sha256": HUB
            }]);
        },
        |s| {
            s["schedule"] = json!({
                "kind": "at", "notBefore": 1_793_404_800_000_u64, "zone": "America/New_York",
                "localWallTime": "2026-10-30T20:00-04:00", "latenessSec": 900,
                "holdIfNewInbound": true
            });
        },
    ];
    for change in changes {
        let mut answers = answers();
        change(&mut answers.review["snapshot"]);
        assert_eq!(refusal(&answers), Some(Refusal::ContentMismatch));
        // The same change with its own hash is a valid, different operation.
        answers.review = review(&answers.review["snapshot"], &json!([]));
        assert_eq!(refusal(&answers), None);
    }
    let mut answers = answers();
    answers.review["contentHash"] = json!(HUB);
    assert_eq!(refusal(&answers), Some(Refusal::ContentMismatch));
}

#[test]
fn flags_are_bound_with_their_details() {
    let flags = json!([
        {"code": "NEW_RECIPIENT", "severity": "ack", "detail": "recipient@example.test"},
        {"code": "EXTERNAL_LINK", "severity": "ack", "detail": "example.test"},
        {"code": "EXTERNAL_LINK", "severity": "ack", "detail": "a.example.test"},
        {"code": "TOOL_CONTEXT_USED", "severity": "info"}
    ]);
    let answers = Answers::new(&email(), &flags);
    let review = answers.check().unwrap();
    assert_eq!(
        review.required_acks(),
        [FlagCode::ExternalLink, FlagCode::NewRecipient]
    );
    assert_eq!(review.flags_hash(), answers.review["flagsHash"]);
    assert_eq!(review.flags().len(), 4);
    assert_eq!(review.flags()[1].detail.as_deref(), Some("example.test"));
    assert_eq!(
        (review.flags()[3].severity, review.flags()[3].detail.clone()),
        (Severity::Info, None)
    );

    let changes: [fn(&mut Value); 3] = [
        |flags| flags[0]["detail"] = json!("someone@example.test"),
        |flags| {
            flags.as_array_mut().unwrap().remove(1);
        },
        |flags| *flags = json!([]),
    ];
    for change in changes {
        let mut answers = Answers::new(&email(), &flags);
        change(&mut answers.review["flags"]);
        assert_eq!(refusal(&answers), Some(Refusal::FlagsMismatch));
    }
    let mut answers = Answers::new(&email(), &flags);
    answers.review["flags"][0]["severity"] = json!("info");
    assert_eq!(refusal(&answers), Some(Refusal::Invalid));
    let mut answers = Answers::new(&email(), &flags);
    answers.review["flags"][2] = answers.review["flags"][1].clone();
    assert_eq!(refusal(&answers), Some(Refusal::Invalid));
}

#[test]
fn another_item_or_hub_is_refused() {
    const OTHER: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RM";
    let mut wrong_id = answers();
    wrong_id.review["id"] = json!(OTHER);
    assert_eq!(refusal(&wrong_id), Some(Refusal::ItemMismatch));
    let mut snapshot = email();
    snapshot["outbox"] = json!(OTHER);
    let wrong_snapshot = Answers::new(&snapshot, &json!([]));
    assert_eq!(refusal(&wrong_snapshot), Some(Refusal::ItemMismatch));

    let mut snapshot = email();
    snapshot["hub"] = json!("b".repeat(64));
    let wrong_hub = Answers::new(&snapshot, &json!([]));
    assert_eq!(refusal(&wrong_hub), Some(Refusal::HubMismatch));
    let mut restored = answers();
    restored.status["epoch"] = json!(2);
    assert_eq!(refusal(&restored), Some(Refusal::HubMismatch));
}

#[test]
fn only_a_confirmed_approver_with_a_readable_status_reviews() {
    let mut pending = answers();
    pending.status["confirmed"] = json!(false);
    pending.status["capabilities"] = json!([]);
    assert_eq!(refusal(&pending), Some(Refusal::NotPermitted));
    let mut reader = answers();
    reader.status["capabilities"] = json!(["read", "draft", "organize"]);
    assert_eq!(refusal(&reader), Some(Refusal::NotPermitted));
    let changes: [fn(&mut Value); 3] = [
        |status| {
            status.as_object_mut().unwrap().remove("testUpstreams");
        },
        |status| status["testUpstreams"] = json!("false"),
        |status| status["extra"] = json!(true),
    ];
    for change in changes {
        let mut answers = answers();
        change(&mut answers.status);
        assert_eq!(refusal(&answers), Some(Refusal::StatusInvalid));
    }
    let mut test_hub = answers();
    test_hub.status["testUpstreams"] = json!(true);
    assert!(test_hub.check().unwrap().test_upstreams());
    assert!(!answers().check().unwrap().test_upstreams());
}

#[test]
fn received_bytes_are_capped_and_strict() {
    let status = serde_json::to_vec(&status()).unwrap();
    let check = |review: &[u8]| {
        Review::check(
            OUTBOX,
            HUB,
            &Fetched {
                status: &status,
                review,
                scheduling: None,
                revisions: None,
            },
        )
        .err()
    };
    let text = serde_json::to_string(&answers().review).unwrap();
    let padded = |length: usize| format!("{text}{}", " ".repeat(length - text.len()));
    assert_eq!(check(padded(1_048_576).as_bytes()), None);
    assert_eq!(check(padded(1_048_577).as_bytes()), Some(Refusal::TooLarge));
    let repeated = text.replacen('{', &format!("{{\"id\":\"{OUTBOX}\","), 1);
    for malformed in [
        repeated.as_bytes(),
        b"",
        b"null",
        b"[]",
        b"\xff",
        &text.as_bytes()[..text.len() - 1],
    ] {
        assert_eq!(check(malformed), Some(Refusal::Invalid));
    }
    for (member, value) in [
        ("state", json!("PENDING")),
        ("stateReason", json!("because")),
        ("requiredUsers", json!([])),
        ("expiresAt", json!(-1)),
        ("extra", json!(1)),
    ] {
        let mut answers = answers();
        answers.review[member] = value;
        assert_eq!(refusal(&answers), Some(Refusal::Invalid), "{member}");
    }
}

#[test]
fn sends_without_an_exact_rendering_are_refused() {
    let mut template = email();
    template["render"] = json!({
        "method": "POST", "url": "https://api.example.test/v1/send",
        "headersSha256": HUB, "bodySha256": HUB
    });
    let mut unstated = chat();
    unstated["chat"].as_object_mut().unwrap().remove("shared");
    let mut with_file = chat();
    with_file["attachments"] = json!([{
        "filename": "a.pdf", "contentType": "application/pdf", "size": 1, "sha256": HUB
    }]);
    for snapshot in [template, unstated, with_file] {
        let answers = Answers::new(&snapshot, &json!([]));
        assert_eq!(refusal(&answers), Some(Refusal::Unsupported));
    }
    assert!(Answers::new(&chat(), &json!([])).check().is_ok());
}

#[test]
fn the_written_local_time_is_compared_with_its_instant() {
    let schedule = |zone: &str, wall: &str| {
        let mut snapshot = email();
        snapshot["schedule"] = json!({
            "kind": "at", "notBefore": 1_793_404_800_000_u64, "zone": zone, "localWallTime": wall,
            "latenessSec": 900, "holdIfNewInbound": false
        });
        Answers::new(&snapshot, &json!([])).check()
    };
    let matching = schedule("America/New_York", "2026-10-30T20:00-04:00").unwrap();
    assert!(matching.local_time_matches());
    let shifted = schedule("America/New_York", "2026-10-30T20:00-05:00").unwrap();
    assert!(!shifted.local_time_matches());
    for unknown in ["Mars/Base", "Etc/Unknown", "Factory"] {
        assert_eq!(
            schedule(unknown, "2026-10-30T20:00-04:00").err(),
            Some(Refusal::TimeUnsupported)
        );
    }
}

#[test]
fn a_missing_or_unreadable_scheduling_status_is_unknown() {
    let mut service = answers();
    service.scheduling = Some(scheduling("service", "unavailable", true));
    let known = service.check().unwrap().scheduling().unwrap();
    assert_eq!(
        (known.mode, known.scheduler, known.sync_paused),
        (HubMode::Service, SchedulerState::Unavailable, true)
    );
    for unknown in [None, Some(json!({"mode": "sidecar"})), Some(json!(null))] {
        let mut answers = answers();
        answers.scheduling = unknown;
        assert!(answers.check().unwrap().scheduling().is_none());
    }
}

/// `email()` frozen at revision `rev` with these authors, and the revisions leading to it.
fn with_history(authors: &[&str], revisions: &[Value]) -> Answers {
    let mut snapshot = email();
    snapshot["source"]["rev"] = json!(revisions.last().unwrap()["rev"]);
    snapshot["source"]["authors"] = authors
        .iter()
        .map(|kind| json!({"kind": kind, "id": if *kind == "owner" { OWNER } else { RUN }}))
        .collect();
    let mut answers = Answers::new(&snapshot, &json!([]));
    answers.revisions = Some(Value::Array(revisions.to_vec()));
    answers
}

fn earlier(body: &str) -> Value {
    email_content(&["recipient@example.test"], "A frozen reply", body)
}

#[test]
fn the_owners_latest_version_is_the_one_to_compare() {
    let compared = |answers: Answers| match answers.check().unwrap().history() {
        History::Compared { before, after } => (before.rev, after.rev),
        other => panic!("{other:?}"),
    };
    // Someone else saved the frozen revision: every change since the owner's own counts.
    assert_eq!(
        compared(with_history(
            &["ai", "owner", "plugin"],
            &[
                revision(1, "ai", &earlier("one")),
                revision(2, "owner", &earlier("two")),
                revision(3, "plugin", &earlier("three")),
                revision(4, "ai", &frozen_content()),
            ],
        )),
        (2, 4)
    );
    // The owner saved it: the step before shows what the owner changed.
    assert_eq!(
        compared(with_history(
            &["owner", "ai"],
            &[
                revision(1, "owner", &earlier("one")),
                revision(2, "ai", &earlier("two")),
                revision(3, "owner", &frozen_content()),
            ],
        )),
        (2, 3)
    );
    // No owner's version among them.
    assert_eq!(
        compared(with_history(
            &["ai"],
            &[
                revision(1, "ai", &earlier("one")),
                revision(2, "ai", &frozen_content()),
            ],
        )),
        (1, 2)
    );
}

#[test]
fn absent_history_is_never_called_the_first_version() {
    assert!(matches!(
        answers().check().unwrap().history(),
        History::Unavailable
    ));
    let first = with_history(&["owner"], &[revision(1, "owner", &frozen_content())]);
    assert!(matches!(first.check().unwrap().history(), History::First));
    let later = with_history(&["ai", "owner"], &[revision(5, "owner", &frozen_content())]);
    assert!(matches!(
        later.check().unwrap().history(),
        History::Unavailable
    ));
}

#[test]
fn a_history_that_does_not_lead_to_the_message_is_refused() {
    let base = || {
        with_history(
            &["ai", "owner"],
            &[
                revision(1, "ai", &earlier("one")),
                revision(2, "owner", &frozen_content()),
            ],
        )
    };
    assert!(base().check().is_ok());
    let other_content = [
        email_content(&["recipient@example.test"], "A frozen reply", "Hello"),
        email_content(&["recipient@example.test"], "Another", frozen_body()),
        email_content(&["other@example.test"], "A frozen reply", frozen_body()),
        json!({
            "channel": "email", "to": ["recipient@example.test"], "cc": ["c@example.test"],
            "bcc": [], "subject": "A frozen reply", "body": frozen_body(), "attachments": []
        }),
        json!({
            "channel": "email", "to": ["recipient@example.test"], "cc": [],
            "bcc": [], "subject": "A frozen reply", "body": frozen_body(), "attachments": [{
                "blobId": RUN, "filename": "a", "contentType": "text/plain", "size": 1,
                "sha256": HUB
            }]
        }),
        json!({"channel": "chat", "threadTs": null, "broadcast": false, "body": frozen_body()}),
    ];
    for content in other_content {
        let mut answers = base();
        answers.revisions.as_mut().unwrap()[1] = revision(2, "owner", &content);
        assert_eq!(refusal(&answers), Some(Refusal::RevisionMismatch));
    }
    let mut unnamed_author = base();
    unnamed_author.revisions.as_mut().unwrap()[0] = revision(1, "plugin", &earlier("one"));
    assert_eq!(refusal(&unnamed_author), Some(Refusal::RevisionMismatch));
    let mut truncated = base();
    truncated
        .revisions
        .as_mut()
        .unwrap()
        .as_array_mut()
        .unwrap()
        .pop();
    assert_eq!(refusal(&truncated), Some(Refusal::RevisionMismatch));
    let mut other_draft = base();
    for index in 0..2 {
        other_draft.revisions.as_mut().unwrap()[index]["draftId"] = json!(RUN);
    }
    assert_eq!(refusal(&other_draft), Some(Refusal::RevisionMismatch));
}

#[test]
fn inconsistent_revisions_are_refused() {
    let base = || {
        with_history(
            &["ai", "owner"],
            &[
                revision(1, "ai", &earlier("one")),
                revision(2, "owner", &frozen_content()),
            ],
        )
    };
    let changes: [fn(&mut Value); 11] = [
        |list| list[0]["contentSha256"] = json!(HUB),
        |list| list[0]["content"]["body"] = json!("changed"),
        |list| list[0]["rev"] = json!(0),
        |list| {
            list.as_array_mut().unwrap().swap(0, 1);
        },
        |list| {
            let first = list[0].clone();
            list.as_array_mut().unwrap().insert(0, first);
        },
        |list| list[0]["createdAt"] = json!(1_792_000_999_000_u64),
        |list| list[0]["draftId"] = json!(RUN),
        |list| list[0]["extra"] = json!(1),
        |list| list[0]["author"] = json!(["ai", RUN]),
        |list| *list = json!([]),
        |list| *list = json!({"items": []}),
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut answers = base();
        change(answers.revisions.as_mut().unwrap());
        assert_eq!(
            refusal(&answers),
            Some(Refusal::RevisionsInvalid),
            "{index}"
        );
    }
}

#[test]
fn a_history_is_bounded() {
    let chain = |count: usize| {
        let mut revisions: Vec<Value> = (1..count as u64)
            .map(|rev| revision(rev, "owner", &earlier("one")))
            .collect();
        revisions.push(revision(count as u64, "owner", &frozen_content()));
        with_history(&["owner"], &revisions)
    };
    assert!(chain(MAX_REVISIONS).check().is_ok());
    assert_eq!(
        refusal(&chain(MAX_REVISIONS + 1)),
        Some(Refusal::RevisionsInvalid)
    );
    let answers = chain(2);
    let status = serde_json::to_vec(&answers.status).unwrap();
    let review = serde_json::to_vec(&answers.review).unwrap();
    let mut revisions = serde_json::to_vec(answers.revisions.as_ref().unwrap()).unwrap();
    for (length, expected) in [
        (MAX_REVISIONS_BYTES, None),
        (MAX_REVISIONS_BYTES + 1, Some(Refusal::RevisionsInvalid)),
    ] {
        revisions.resize(length, b' ');
        let fetched = Fetched {
            status: &status,
            review: &review,
            scheduling: None,
            revisions: Some(&revisions),
        };
        assert_eq!(Review::check(OUTBOX, HUB, &fetched).err(), expected);
    }
    let long = |body: &str| {
        with_history(
            &["owner"],
            &[
                revision(1, "owner", &earlier(body)),
                revision(2, "owner", &frozen_content()),
            ],
        )
    };
    assert!(long(&"a".repeat(100_000)).check().is_ok());
    for refused in ["a".repeat(100_001), "e\u{301}".to_owned(), "a\r\n".into()] {
        assert_eq!(refusal(&long(&refused)), Some(Refusal::RevisionsInvalid));
    }
}

#[test]
fn a_chat_history_matches_its_thread() {
    let content = |thread: Value, broadcast: bool| json!({"channel": "chat", "threadTs": thread, "broadcast": broadcast, "body": frozen_body()});
    let answers = |thread: Value, broadcast: bool| {
        let mut snapshot = chat();
        snapshot["chat"]["threadTs"] = json!("1700000000.000100");
        let mut answers = Answers::new(&snapshot, &json!([]));
        answers.revisions = Some(json!([revision(1, "owner", &content(thread, broadcast))]));
        answers
    };
    assert!(answers(json!("1700000000.000100"), false).check().is_ok());
    for (thread, broadcast) in [
        (json!("1700000000.000200"), false),
        (json!(null), false),
        (json!("1700000000.000100"), true),
    ] {
        assert_eq!(
            refusal(&answers(thread, broadcast)),
            Some(Refusal::RevisionMismatch)
        );
    }
}

#[test]
fn a_refusal_or_debug_output_carries_no_content() {
    let review = answers().check().unwrap();
    let shown = format!("{review:?}");
    assert!(!shown.contains("example.test") && !shown.contains("frozen"));
    assert!(shown.contains(review.content_hash()));
    let mut codes = std::collections::BTreeSet::new();
    for refusal in [
        Refusal::Unavailable,
        Refusal::StatusInvalid,
        Refusal::NotPermitted,
        Refusal::TooLarge,
        Refusal::Invalid,
        Refusal::ContentMismatch,
        Refusal::FlagsMismatch,
        Refusal::ItemMismatch,
        Refusal::HubMismatch,
        Refusal::Unsupported,
        Refusal::TimeUnsupported,
        Refusal::RevisionsInvalid,
        Refusal::RevisionMismatch,
        Refusal::TooManyFlags,
        Refusal::TooManyLinks,
        Refusal::RenderMismatch,
    ] {
        assert_eq!(refusal.to_string(), refusal.code());
        assert!(refusal.code().starts_with("REVIEW_") && refusal.explanation().ends_with('.'));
        assert!(codes.insert(refusal.code()));
    }
}
