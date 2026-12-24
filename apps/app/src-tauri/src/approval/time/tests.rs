use std::process::Command;

use draftyak_protocol::jcs::canonicalize;
use serde_json::{Value, json};

use super::{Clock, Local, MINUTE_MS, Notice, Obstacle, Row, Timing, Tone, obstacle, relative};
use crate::approval::snapshot::{
    Review,
    tests::{Answers, EXPIRES_AT, email, scheduling},
};

const HOUR: u64 = 60 * MINUTE_MS;
const DAY: u64 = 24 * HOUR;

fn dst() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../../spec/vectors/schedule/dst.json"
    ))
    .unwrap()
}

/// The window's wording of a `YYYY-MM-DDTHH:mm±HH:MM`, worked out without the code under test.
fn worded(wall: &str) -> (String, String) {
    const MONTHS: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    const DAYS: [&str; 7] = [
        "Thursday",
        "Friday",
        "Saturday",
        "Sunday",
        "Monday",
        "Tuesday",
        "Wednesday",
    ];
    let number = |range: std::ops::Range<usize>| wall[range].parse::<i64>().unwrap();
    let (year, month, day) = (number(0..4), number(5..7), number(8..10));
    let leap = |year: i64| year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let mut days: i64 = (1970..year)
        .map(|year| if leap(year) { 366 } else { 365 })
        .sum();
    days -= (year..1970)
        .map(|year| if leap(year) { 366 } else { 365 })
        .sum::<i64>();
    for passed in 1..month {
        days += match passed {
            2 if leap(year) => 29,
            2 => 28,
            4 | 6 | 9 | 11 => 30,
            _ => 31,
        };
    }
    days += day - 1;
    (
        format!(
            "{} {day} {} {year}, {}",
            DAYS[days.rem_euclid(7) as usize],
            MONTHS[month as usize - 1],
            &wall[11..16]
        ),
        format!("UTC{}", &wall[16..]),
    )
}

fn row<'a>(timing: &'a Timing, label: &str) -> Option<&'a Row> {
    timing.rows.iter().find(|row| row.label == label)
}

fn note<'a>(timing: &'a Timing, label: &str) -> &'a str {
    row(timing, label).unwrap().note.as_deref().unwrap()
}

fn scheduled(not_before: u64, zone: &str, wall: &str) -> Review {
    let mut snapshot = email();
    snapshot["schedule"] = json!({
        "kind": "at", "notBefore": not_before, "zone": zone, "localWallTime": wall,
        "latenessSec": 3600, "holdIfNewInbound": true
    });
    let mut answers = Answers::new(&snapshot, &json!([]));
    answers.review["expiresAt"] = json!(not_before + DAY);
    answers.check().unwrap()
}

/// Friday 30 October 2026, 20:00 in New York and Saturday 31 October, 00:00 in UTC.
const SEND: u64 = 1_793_404_800_000;
const NEW_YORK: &str = "America/New_York";
const WALL: &str = "2026-10-30T20:00-04:00";

#[test]
fn every_shared_rendering_is_worded_with_its_own_date_offset_and_zone() {
    let (mut worded_cases, mut refused) = (0, 0);
    for case in dst()["renderingCases"].as_array().unwrap() {
        let (instant, zone) = (
            case["notBefore"].as_u64().unwrap(),
            case["zone"].as_str().unwrap(),
        );
        let local = Local::at(instant, zone);
        if let Some(wall) = case["localWallTime"].as_str() {
            let (date_time, offset) = worded(wall);
            assert_eq!(
                local,
                Some(Local {
                    date_time,
                    zone: format!("{offset}, {zone}")
                }),
                "{}",
                case["id"]
            );
            worded_cases += 1;
        } else {
            assert_eq!(local, None, "{}", case["id"]);
            refused += 1;
        }
    }
    assert_eq!((worded_cases, refused), (28, 8));
}

#[test]
fn every_shared_scheduled_snapshot_shows_its_window() {
    let mut zones = std::collections::BTreeSet::new();
    let document = dst();
    let cases = document["snapshots"].as_array().unwrap();
    for case in cases {
        let id = &case["id"];
        let snapshot = &case["snapshot"];
        let mut answers = Answers::new(snapshot, &json!([]));
        assert_eq!(answers.review["contentHash"], case["contentHash"], "{id}");
        assert!(!canonicalize(snapshot).unwrap().is_empty());
        let (iat, not_before) = (
            case["iat"].as_u64().unwrap(),
            case["window"]["notBefore"].as_u64().unwrap(),
        );
        answers.review["expiresAt"] = json!(not_before + DAY);
        let review = answers.check().unwrap();
        assert!(review.local_time_matches(), "{id}");

        let schedule = &snapshot["schedule"];
        let zone = schedule["zone"].as_str().unwrap();
        zones.insert(zone.to_owned());
        let timing = Timing::new(&review, &Clock::new(iat, Some(zone)));
        let (date_time, offset) = worded(schedule["localWallTime"].as_str().unwrap());
        assert_eq!(row(&timing, "Send time").unwrap().value, date_time, "{id}");
        assert_eq!(
            note(&timing, "Send time"),
            format!("{offset}, {zone}, in 30 days")
        );
        assert!(row(&timing, "On this computer").is_none());
        let deadline = Local::at(case["window"]["deliverBy"].as_u64().unwrap(), zone).unwrap();
        assert_eq!(
            row(&timing, "Not sent after").unwrap().value,
            deadline.date_time
        );
        let lateness = match schedule["latenessSec"].as_u64().unwrap() {
            900 => "15 minutes",
            3600 => "1 hour",
            14_400 => "4 hours",
            _ => "24 hours",
        };
        assert!(
            note(&timing, "Not sent after").starts_with(lateness),
            "{id}"
        );
        assert!(
            timing
                .notices
                .iter()
                .all(|notice| notice.tone == Tone::Info)
        );

        // Thirty days ahead is the furthest allowed.
        assert_eq!(obstacle(&review, iat), None, "{id}");
        assert_eq!(
            obstacle(&review, iat - 1),
            Some(Obstacle::SendTimeTooFar),
            "{id}"
        );
    }
    assert_eq!((cases.len(), zones.len()), (12, 3));
}

#[test]
fn a_wrong_local_time_warns_with_the_exact_instant() {
    // The clock change makes 01:30 happen twice in New York on 1 November 2026.
    let second = 1_793_514_600_000;
    let matching = scheduled(second, NEW_YORK, "2026-11-01T01:30-05:00");
    let clock = Clock::new(second - DAY, Some(NEW_YORK));
    assert!(
        Timing::new(&matching, &clock)
            .notices
            .iter()
            .all(|notice| notice.tone == Tone::Info)
    );
    assert_eq!(obstacle(&matching, second - DAY), None);

    let earlier = scheduled(second, NEW_YORK, "2026-11-01T01:30-04:00");
    let timing = Timing::new(&earlier, &clock);
    assert_eq!(
        timing.notices[0],
        Notice::warning(
            "The message gives its send time as 2026-11-01T01:30-04:00 in America/New_York, but \
             it would be sent at 2026-11-01T06:30:00Z. Set the time again before you approve it."
        )
    );
    assert_eq!(
        row(&timing, "Send time").unwrap().value,
        "Sunday 1 November 2026, 01:30"
    );
    assert!(note(&timing, "Send time").starts_with("UTC-05:00, America/New_York"));
    assert_eq!(
        obstacle(&earlier, second - DAY),
        Some(Obstacle::LocalTimeMismatch)
    );
}

#[test]
fn the_exact_instant_keeps_its_milliseconds() {
    let timing = Timing::new(
        &scheduled(SEND + 59_007, NEW_YORK, WALL),
        &Clock::new(SEND, None),
    );
    assert_eq!(
        row(&timing, "Exact instant").unwrap().value,
        "2026-10-31T00:00:59.007Z"
    );
}

#[test]
fn this_computers_time_is_added_when_its_zone_differs() {
    let review = scheduled(SEND, NEW_YORK, WALL);
    let at = |zone: Option<&str>| Timing::new(&review, &Clock::new(SEND - 3 * HOUR, zone));
    let elsewhere = at(Some("Asia/Kolkata"));
    let here = row(&elsewhere, "On this computer").unwrap();
    assert_eq!(here.value, "Saturday 31 October 2026, 05:30");
    assert_eq!(here.note.as_deref(), Some("UTC+05:30, Asia/Kolkata"));
    assert!(note(&elsewhere, "Approve before").contains("Asia/Kolkata, in 27 hours"));

    for same in [NEW_YORK, "america/new_york"] {
        assert!(row(&at(Some(same)), "On this computer").is_none());
    }
    for unknown in [None, Some("Etc/Unknown"), Some("Mars/Base"), Some("")] {
        let timing = at(unknown);
        assert!(row(&timing, "On this computer").is_none());
        assert!(note(&timing, "Approve before").starts_with("UTC+00:00, UTC"));
        assert!(timing.notices.iter().any(|notice| {
            notice
                .text
                .starts_with("This computer's time zone couldn't be read")
        }));
    }
}

#[test]
fn distances_are_whole_units_that_are_never_overstated() {
    let now = SEND;
    for (ahead, expected) in [
        (1, "in less than a minute"),
        (MINUTE_MS - 1, "in less than a minute"),
        (MINUTE_MS, "in 1 minute"),
        (HOUR - 1, "in 59 minutes"),
        (HOUR, "in 1 hour"),
        (HOUR + 2 * MINUTE_MS, "in 1 hour 2 minutes"),
        (DAY, "in 24 hours"),
        (2 * DAY - 1, "in 47 hours 59 minutes"),
        (2 * DAY, "in 2 days"),
        (2 * DAY + HOUR, "in 2 days 1 hour"),
        ((1 << 31) - 1, "in 24 days 20 hours"),
        (1 << 31, "in 24 days 20 hours"),
        ((1 << 31) + 1, "in 24 days 20 hours"),
        (30 * DAY, "in 30 days"),
    ] {
        assert_eq!(relative(now + ahead, now), expected);
    }
    for (past, expected) in [
        (0, "less than a minute ago"),
        (MINUTE_MS, "1 minute ago"),
        (3 * DAY + 5 * HOUR, "3 days 5 hours ago"),
    ] {
        assert_eq!(relative(now - past, now), expected);
    }
}

#[test]
fn approving_is_pointless_outside_the_request_and_its_times() {
    let review = scheduled(SEND, NEW_YORK, WALL);
    assert_eq!(obstacle(&review, SEND - 1), None);
    assert_eq!(obstacle(&review, SEND), Some(Obstacle::SendTimePassed));
    assert_eq!(obstacle(&review, SEND + DAY), Some(Obstacle::RequestEnded));
    for boundary in [(1_u64 << 31) - 1, 1 << 31, (1 << 31) + 1] {
        assert_eq!(obstacle(&review, SEND - boundary), None);
    }

    let mut answers = Answers::new(&email(), &json!([]));
    let now_send = answers.check().unwrap();
    assert_eq!(obstacle(&now_send, EXPIRES_AT - 1), None);
    assert_eq!(
        obstacle(&now_send, EXPIRES_AT),
        Some(Obstacle::RequestEnded)
    );
    for state in [
        "APPROVED",
        "SCHEDULED",
        "SENT",
        "NEEDS_REAPPROVAL",
        "EXPIRED",
    ] {
        answers.review["state"] = json!(state);
        assert_eq!(
            obstacle(&answers.check().unwrap(), 0),
            Some(Obstacle::NotPending),
            "{state}"
        );
    }
    let codes: std::collections::BTreeSet<_> = [
        Obstacle::NotPending,
        Obstacle::RequestEnded,
        Obstacle::SendTimePassed,
        Obstacle::SendTimeTooFar,
        Obstacle::LocalTimeMismatch,
    ]
    .map(Obstacle::code)
    .into();
    assert_eq!(codes.len(), 5);
}

#[test]
fn an_immediate_send_shows_its_limit_and_both_deadlines() {
    let review = Answers::new(&email(), &json!([])).check().unwrap();
    let timing = Timing::new(
        &review,
        &Clock::new(EXPIRES_AT - 90 * MINUTE_MS, Some(NEW_YORK)),
    );
    assert_eq!(
        row(&timing, "Send time").unwrap().value,
        "Now, once approved"
    );
    assert_eq!(
        row(&timing, "Not sent after").unwrap().value,
        "15 minutes after approval"
    );
    assert_eq!(
        row(&timing, "Approve before").unwrap(),
        &Row::new(
            "Approve before",
            "Sunday 18 October 2026, 13:02",
            Some("UTC-04:00, America/New_York, in 1 hour 30 minutes".into())
        )
    );
    assert!(row(&timing, "Exact instant").is_none());
}

#[test]
fn availability_names_what_must_run_and_what_a_missed_window_means() {
    let texts = |status: Option<Value>, at: bool| {
        let mut snapshot = email();
        if at {
            snapshot["schedule"] = json!({
                "kind": "at", "notBefore": SEND, "zone": NEW_YORK, "localWallTime": WALL,
                "latenessSec": 900, "holdIfNewInbound": false
            });
        }
        let mut answers = Answers::new(&snapshot, &json!([]));
        answers.scheduling = status;
        let timing = Timing::new(
            &answers.check().unwrap(),
            &Clock::new(SEND - HOUR, Some(NEW_YORK)),
        );
        timing.notices
    };
    let desktop = texts(Some(scheduling("sidecar", "running", false)), true);
    assert_eq!(
        desktop,
        [
            Notice::info(
                "The hub's desktop must be awake, online and running DraftYak at the send time. A \
                 closed lid, an empty battery or suspend stops the send."
            ),
            Notice::info(
                "If it can't be sent by Friday 30 October 2026, 20:15, it isn't sent late or \
                 right away. It needs a new approval."
            ),
        ]
    );
    let service = texts(Some(scheduling("service", "unavailable", true)), true);
    assert!(
        service[0]
            .text
            .contains("with the hub's service running, at the send time")
    );
    assert_eq!(service.len(), 4);
    assert_eq!(service[2].tone, Tone::Warning);
    assert!(
        service[2]
            .text
            .starts_with("The hub's scheduler isn't running.")
    );
    assert_eq!(
        service[3],
        Notice::info("Sync is paused. That doesn't stop an approved send.")
    );
    let unknown = texts(None, false);
    assert!(unknown[0].text.contains("until the message is sent"));
    assert_eq!(
        unknown[2],
        Notice::warning("The hub's scheduling status couldn't be read.")
    );
}

#[test]
fn the_reply_choice_is_shown() {
    let hold = |hold: bool| {
        let mut snapshot = email();
        snapshot["schedule"] = json!({
            "kind": "at", "notBefore": SEND, "zone": NEW_YORK, "localWallTime": WALL,
            "latenessSec": 86400, "holdIfNewInbound": hold
        });
        let review = Answers::new(&snapshot, &json!([])).check().unwrap();
        let timing = Timing::new(&review, &Clock::new(SEND - HOUR, None));
        row(&timing, "If a reply arrives first")
            .unwrap()
            .value
            .clone()
    };
    assert_eq!(hold(true), "The message is held for you");
    assert_eq!(hold(false), "The message is still sent");
}

const CHILD: &str = "DRAFTYAK_TEST_SYSTEM_ZONE";

#[test]
fn the_systems_zone_is_read_by_name() {
    if std::env::var_os(CHILD).is_some() {
        println!("zone={:?}", Clock::system().zone());
        return;
    }
    let zone_with = |tz: &str| {
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "approval::time::tests::the_systems_zone_is_read_by_name",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env("TZ", tz)
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        let start = text.find("zone=").unwrap() + 5;
        text[start..].lines().next().unwrap().to_owned()
    };
    assert_eq!(
        zone_with("Australia/Lord_Howe"),
        "Some(\"Australia/Lord_Howe\")"
    );
    assert_eq!(zone_with("Europe/London"), "Some(\"Europe/London\")");
    // A rule without a name, or an unknown name, isn't shown as if it were a zone.
    assert_eq!(zone_with("EST5EDT,M3.2.0,M11.1.0"), "None");
    assert_eq!(zone_with("Mars/Base"), "None");

    let now = Clock::system();
    assert!(now.now() > 1_790_000_000_000);
    assert!(now.here(now.now()).is_some());
}
