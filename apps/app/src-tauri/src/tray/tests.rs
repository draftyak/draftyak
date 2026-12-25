use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use draftyak_protocol::scheduled_summary::{ScheduledSummary, parse_scheduled_summary};
use serde_json::{Value, json};

use super::Log;
use super::desk::{Desk, TrayMenu};
use super::hub::{HUB_UNAVAILABLE, HubLink, HubState};
use super::send::{When, address, when};
use super::view::{Awake, Facts, Pause, View, view};
use crate::autostart::tests::{Fake, Folder, autostart};
use crate::autostart::{AUTOSTART_UNAVAILABLE, Autostart, Blocked, Entry, Shown};

const WAIT: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(200);
const NEVER: Duration = Duration::from_secs(3600);
/// 2026-10-18T13:00-05:00.
const AT: u64 = 1_792_346_400_000;

pub(crate) fn item(number: u64) -> Value {
    let not_before = AT + number * 60_000;
    json!({
        "outboxId": format!("01JAZ3W3B6Q8M2V0G5T9S{number:05}"),
        "accountId": "01JAZ3W3B6Q8M2V0G5T9K4X7RD",
        "alias": "work",
        "destination": format!("person{number}@example.test"),
        "destinationTruncated": false,
        "moreRecipients": 0,
        "schedule": {
            "kind": "at",
            "notBefore": not_before,
            "zone": "America/Chicago",
            "localWallTime": format!("2026-10-18T13:{number:02}-05:00"),
            "latenessSec": 900,
            "holdIfNewInbound": true,
        },
        "deliverBy": not_before + 900_000,
    })
}

/// The hub's answer with these items, `scheduled` of them in all and `approvals` waiting.
pub(crate) fn answer(scope: char, items: &[Value], scheduled: u64, approvals: u64) -> Value {
    let ids: Vec<_> = (0..approvals.min(20))
        .map(|id| format!("01JAZ3W3B6Q8M2V0G5T9A{id:05}"))
        .collect();
    json!({
        "scheduling": { "mode": "sidecar", "scheduler": "running", "syncPaused": false },
        "scopeHash": scope.to_string().repeat(64),
        "pendingApprovalCount": approvals,
        "pendingApprovalIds": ids,
        "scheduledCount": scheduled,
        "items": items,
    })
}

pub(crate) fn summary(answer: &Value) -> ScheduledSummary {
    parse_scheduled_summary(answer.to_string().as_bytes()).expect("a valid summary")
}

pub(crate) fn blocked() -> Autostart {
    Autostart::new(Err(Blocked::Path), PathBuf::new())
}

fn autostart_shown() -> Shown {
    blocked().shown()
}

fn running(answer: &Value) -> View {
    view(&Facts {
        hub: HubState::Running,
        summary: Some(summary(answer)),
        awake: Awake::NotAsked,
        pause_failed: false,
        autostart: autostart_shown(),
    })
}

#[test]
fn the_tray_shows_the_counts_and_the_next_send() {
    let shown = running(&answer('a', &[item(0), item(1)], 2, 3));
    assert_eq!(
        shown,
        View {
            status: "DraftYak is running",
            approvals: "3 drafts wait for your approval".into(),
            next: "Next send: 2026-10-18 13:00 America/Chicago (1 of 2), work: \
                   person0@example.test"
                .into(),
            pause: Pause::Running,
            pair: true,
            autostart: autostart_shown(),
            tooltip: "DraftYak is running\n3 drafts wait for your approval\n\
                      Next send: 2026-10-18 13:00 America/Chicago"
                .into(),
        }
    );
    let one = running(&answer('a', &[item(0)], 1, 1));
    assert_eq!(one.approvals, "1 draft waits for your approval");
    assert!(!one.next.contains("1 of"));
    let none = running(&answer('a', &[], 0, 0));
    assert_eq!(none.approvals, "Nothing waits for your approval");
    assert_eq!(none.next, "No scheduled sends");
}

#[test]
fn a_device_can_be_paired_only_while_the_hub_runs_here() {
    for hub in [
        HubState::Elsewhere,
        HubState::Starting,
        HubState::Opening,
        HubState::Running,
        HubState::Stopped,
    ] {
        let shown = view(&Facts {
            hub,
            summary: None,
            awake: Awake::NotAsked,
            pause_failed: false,
            autostart: autostart_shown(),
        });
        assert_eq!(shown.pair, hub == HubState::Running);
    }
}

#[test]
fn each_state_has_its_own_status_and_only_a_known_one_can_be_paused() {
    let status = |hub, summary: Option<&Value>, awake, pause_failed| {
        view(&Facts {
            hub,
            summary: summary.map(super::tests::summary),
            awake,
            pause_failed,
            autostart: autostart_shown(),
        })
    };
    let known = answer('a', &[item(0)], 1, 0);
    let mut paused = known.clone();
    paused["scheduling"]["syncPaused"] = json!(true);
    let mut unavailable = known.clone();
    unavailable["scheduling"]["scheduler"] = json!("unavailable");

    let mut seen = std::collections::BTreeSet::new();
    for (hub, summary, awake, failed, pause) in [
        (
            HubState::Elsewhere,
            None,
            Awake::NotAsked,
            false,
            Pause::Unknown,
        ),
        (
            HubState::Starting,
            None,
            Awake::NotAsked,
            false,
            Pause::Unknown,
        ),
        (
            HubState::Opening,
            None,
            Awake::NotAsked,
            false,
            Pause::Unknown,
        ),
        (
            HubState::Stopped,
            None,
            Awake::NotAsked,
            false,
            Pause::Unknown,
        ),
        (
            HubState::Running,
            None,
            Awake::NotAsked,
            false,
            Pause::Unknown,
        ),
        (
            HubState::Running,
            Some(&known),
            Awake::Held,
            false,
            Pause::Running,
        ),
        (
            HubState::Running,
            Some(&known),
            Awake::NotHeld,
            false,
            Pause::Running,
        ),
        (
            HubState::Running,
            Some(&paused),
            Awake::Held,
            false,
            Pause::Paused,
        ),
        (
            HubState::Running,
            Some(&unavailable),
            Awake::Held,
            false,
            Pause::Running,
        ),
        (
            HubState::Running,
            Some(&known),
            Awake::Held,
            true,
            Pause::Running,
        ),
    ] {
        let shown = status(hub, summary, awake, failed);
        assert_eq!(shown.pause, pause);
        assert!(seen.insert(shown.status), "{} twice", shown.status);
        assert!(shown.tooltip.starts_with(shown.status));
    }
    assert!(!Pause::Unknown.enabled());
    assert_eq!(Pause::Paused.text(), "Resume sync");
}

#[test]
fn an_older_answer_is_not_shown_once_the_hub_left() {
    let known = answer('a', &[item(0)], 1, 4);
    for hub in [
        HubState::Elsewhere,
        HubState::Starting,
        HubState::Opening,
        HubState::Stopped,
    ] {
        let shown = view(&Facts {
            hub,
            summary: Some(summary(&known)),
            awake: Awake::NotAsked,
            pause_failed: false,
            autostart: autostart_shown(),
        });
        assert_eq!(shown.approvals, "Approvals: not known");
        assert_eq!(shown.next, "Next send: not known");
        assert_eq!(shown.pause, Pause::Unknown);
    }
}

#[test]
fn long_text_is_cut_on_a_character_and_the_tooltip_never_names_a_recipient() {
    let mut long = item(0);
    long["destination"] = json!("é".repeat(256));
    long["destinationTruncated"] = json!(true);
    long["moreRecipients"] = json!(299);
    long["schedule"]["zone"] = json!("America/Argentina/ComodRivadavia");
    long["schedule"]["localWallTime"] = json!("2026-10-18T15:00-03:00");
    let mut full = answer('a', &[long], 1, 0);
    full["pendingApprovalCount"] = json!(9_007_199_254_740_991u64);
    full["pendingApprovalIds"] = answer('a', &[], 0, 20)["pendingApprovalIds"].clone();
    let shown = running(&full);
    assert!(
        shown
            .next
            .ends_with(&format!("work: {}… and 299 more", "é".repeat(40))),
        "{}",
        shown.next
    );
    // It is just as long as Windows shows, and a longer status costs its end.
    assert!(shown.tooltip.ends_with("ComodRivadavia"));
    let cut = view(&Facts {
        hub: HubState::Running,
        summary: Some(summary(&full)),
        awake: Awake::NotHeld,
        pause_failed: false,
        autostart: autostart_shown(),
    });
    for tooltip in [shown.tooltip, cut.tooltip] {
        assert_eq!(tooltip.encode_utf16().count(), 127);
        assert!(!tooltip.contains('é'));
    }

    let whole = summary(&answer('a', &[item(0)], 1, 0));
    assert_eq!(address(&whole.items()[0], 80), "person0@example.test");
    let mut nobody = item(0);
    nobody["destination"] = json!("");
    let nobody = summary(&answer('a', &[nobody], 1, 0));
    assert_eq!(address(&nobody.items()[0], 80), "no recipient");
}

#[test]
fn a_send_shows_its_instant_and_the_approved_time_where_the_two_differ() {
    let read = |zone: &str, wall: &str| {
        let mut changed = item(0);
        changed["schedule"]["zone"] = json!(zone);
        changed["schedule"]["localWallTime"] = json!(wall);
        when(&summary(&answer('a', &[changed], 1, 0)).items()[0])
    };
    let expected = |local: &str, zone: &str, approved: Option<&str>| When {
        local: local.into(),
        zone: zone.into(),
        approved_as: approved.map(str::to_owned),
    };
    assert_eq!(
        read("America/Chicago", "2026-10-18T13:00-05:00"),
        expected("2026-10-18 13:00", "America/Chicago", None)
    );
    assert_eq!(
        read("America/Chicago", "2026-10-18T12:00-06:00"),
        expected(
            "2026-10-18 13:00",
            "America/Chicago",
            Some("2026-10-18 12:00")
        )
    );
    assert_eq!(
        read("Mars/Olympus", "2026-10-18T13:00-05:00"),
        expected(
            "2026-10-18 18:00",
            "UTC",
            Some("2026-10-18 13:00 Mars/Olympus")
        )
    );
}

/// An app that runs no hub.
pub(crate) struct NoHub;

impl HubLink for NoHub {
    fn state(&self) -> HubState {
        HubState::Elsewhere
    }

    fn scheduled_summary(&self) -> Result<Vec<u8>, &'static str> {
        Err(HUB_UNAVAILABLE)
    }

    fn pause_sync(&self, _paused: bool) -> Result<(), &'static str> {
        Err(HUB_UNAVAILABLE)
    }

    fn resumed(&self) -> Result<(), &'static str> {
        Err(HUB_UNAVAILABLE)
    }

    fn stop(&self, _drain: Duration) -> Result<(), &'static str> {
        Ok(())
    }
}

/// A hub that answers what the test puts in and writes down what it was asked.
pub(crate) struct FakeHub {
    pub state: Mutex<HubState>,
    pub summary: Mutex<Result<Vec<u8>, &'static str>>,
    pub refuse_pause: Mutex<bool>,
    pub calls: Mutex<Vec<String>>,
}

impl FakeHub {
    pub fn new(answer: &Value) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(HubState::Running),
            summary: Mutex::new(Ok(answer.to_string().into_bytes())),
            refuse_pause: Mutex::new(false),
            calls: Mutex::default(),
        })
    }

    pub fn answer(&self, answer: &Value) {
        *self.summary.lock().unwrap() = Ok(answer.to_string().into_bytes());
    }

    fn call(&self, name: impl Into<String>) {
        self.calls.lock().unwrap().push(name.into());
    }
}

impl HubLink for FakeHub {
    fn state(&self) -> HubState {
        *self.state.lock().unwrap()
    }

    fn scheduled_summary(&self) -> Result<Vec<u8>, &'static str> {
        self.call("summary");
        self.summary.lock().unwrap().clone()
    }

    fn pause_sync(&self, paused: bool) -> Result<(), &'static str> {
        self.call(format!("pause {paused}"));
        if *self.refuse_pause.lock().unwrap() {
            return Err(HUB_UNAVAILABLE);
        }
        if let Ok(answer) = self.summary.lock().unwrap().as_mut() {
            let mut value: Value = serde_json::from_slice(answer).unwrap();
            value["scheduling"]["syncPaused"] = json!(paused);
            *answer = value.to_string().into_bytes();
        }
        Ok(())
    }

    fn resumed(&self) -> Result<(), &'static str> {
        self.call("resumed");
        Ok(())
    }

    fn stop(&self, drain: Duration) -> Result<(), &'static str> {
        self.call(format!("stop {}", drain.as_secs()));
        Ok(())
    }
}

pub(crate) struct Menu(pub Sender<View>);

impl TrayMenu for Menu {
    fn show(&mut self, view: &View) {
        let _ = self.0.send(view.clone());
    }
}

pub(crate) fn log() -> (Log, Receiver<&'static str>) {
    let (sender, codes) = mpsc::channel();
    let sender = Mutex::new(sender);
    let log = Arc::new(move |code| {
        let _ = sender.lock().unwrap().send(code);
    });
    (log, codes)
}

fn desk(hub: Arc<dyn HubLink>, every: Duration) -> (Desk, Receiver<View>) {
    let (sender, views) = mpsc::channel();
    let menu = Box::new(Menu(sender));
    let desk = Desk::start_every(every, hub, Arc::new(blocked()), menu, log().0).unwrap();
    (desk, views)
}

#[test]
fn the_tray_follows_the_hub_and_shows_nothing_twice() {
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 2));
    let (desk, views) = desk(hub.clone(), NEVER);
    let next = || views.recv_timeout(WAIT).unwrap();
    assert_eq!(next().pause, Pause::Unknown, "before the first answer");
    assert_eq!(next().approvals, "2 drafts wait for your approval");
    desk.refresh();
    assert!(views.recv_timeout(QUIET).is_err());
    hub.answer(&answer('b', &[], 0, 0));
    desk.refresh();
    assert_eq!(next().next, "No scheduled sends");
    desk.awake(Awake::NotHeld);
    assert_eq!(
        next().status,
        "This computer may sleep before a scheduled send"
    );
    *hub.state.lock().unwrap() = HubState::Stopped;
    desk.refresh();
    assert_eq!(next().next, "Next send: not known");
    desk.stop();
    assert!(views.recv_timeout(WAIT).is_err(), "the thread ended");
}

#[test]
fn a_failed_oversized_or_broken_answer_clears_the_counts() {
    let good = answer('a', &[item(0)], 1, 2);
    let mut unknown = good.clone();
    unknown["extra"] = json!(1);
    for bad in [
        Err(HUB_UNAVAILABLE),
        Ok(Vec::new()),
        Ok(vec![b' '; 8193]),
        Ok(unknown.to_string().into_bytes()),
    ] {
        let hub = FakeHub::new(&good);
        let (desk, views) = desk(hub.clone(), NEVER);
        let next = || views.recv_timeout(WAIT).unwrap();
        next();
        assert_eq!(next().pause, Pause::Running);
        *hub.summary.lock().unwrap() = bad;
        desk.refresh();
        let shown = next();
        assert_eq!(shown.approvals, "Approvals: not known");
        assert_eq!(shown.pause, Pause::Unknown);
        assert!(!shown.next.contains("person0"));
    }
}

#[test]
fn pausing_asks_the_hub_and_shows_what_the_hub_says_then() {
    let hub = FakeHub::new(&answer('a', &[], 0, 0));
    let (desk, views) = desk(hub.clone(), NEVER);
    let next = || views.recv_timeout(WAIT).unwrap();
    next();
    assert_eq!(next().pause, Pause::Running);
    desk.change_pause();
    assert_eq!(next().pause, Pause::Paused);
    desk.change_pause();
    assert_eq!(next().pause, Pause::Running);

    *hub.refuse_pause.lock().unwrap() = true;
    desk.change_pause();
    let failed = next();
    assert_eq!(failed.pause, Pause::Running);
    assert_eq!(failed.status, "Sync couldn't be changed: try again");
    desk.refresh();
    assert_eq!(next().status, "DraftYak is running");

    let asked: Vec<_> = hub.calls.lock().unwrap().clone();
    let asked: Vec<_> = asked.iter().filter(|call| *call != "summary").collect();
    assert_eq!(asked, ["pause true", "pause false", "pause true"]);
}

#[test]
fn without_a_known_state_pausing_asks_for_nothing() {
    let hub = FakeHub::new(&answer('a', &[], 0, 0));
    *hub.summary.lock().unwrap() = Err(HUB_UNAVAILABLE);
    let (desk, views) = desk(hub.clone(), NEVER);
    views.recv_timeout(WAIT).unwrap();
    desk.change_pause();
    desk.refresh();
    assert!(views.recv_timeout(QUIET).is_err());
    let calls = hub.calls.lock().unwrap();
    assert!(calls.iter().all(|call| call == "summary"), "{calls:?}");
}

#[test]
fn the_tray_reads_again_by_itself() {
    let hub = FakeHub::new(&answer('a', &[], 0, 0));
    let (_desk, views) = desk(hub.clone(), Duration::from_millis(50));
    let next = || views.recv_timeout(WAIT).unwrap();
    next();
    assert_eq!(next().approvals, "Nothing waits for your approval");
    hub.answer(&answer('b', &[], 0, 1));
    assert_eq!(next().approvals, "1 draft waits for your approval");
}

#[test]
fn starting_at_sign_in_is_settled_by_the_first_hub_and_then_follows_the_user() {
    let hub = FakeHub::new(&answer('a', &[], 0, 0));
    *hub.state.lock().unwrap() = HubState::Elsewhere;
    let (autostart, entry, _folder) = autostart(Entry::Missing);
    let (sender, views) = mpsc::channel();
    let menu = Box::new(Menu(sender));
    let desk = Desk::start_every(NEVER, hub.clone(), Arc::new(autostart), menu, log().0).unwrap();
    let next = || views.recv_timeout(WAIT).unwrap().autostart;
    assert!(!next().on);
    desk.refresh();
    assert!(views.recv_timeout(QUIET).is_err(), "no hub runs here");
    *hub.state.lock().unwrap() = HubState::Running;
    desk.refresh();
    assert!(next().on);
    desk.change_autostart();
    assert!(!next().on);
    desk.refresh();
    assert!(views.recv_timeout(QUIET).is_err(), "off stays off");
    desk.change_autostart();
    assert!(next().on);
    assert_eq!(entry.calls(), ["write", "remove", "write", "allow"]);
}

#[test]
fn a_choice_that_failed_moves_the_tick_back_and_is_logged() {
    let folder = Folder::new();
    let autostart = Autostart::new(
        Ok(Box::new(Fake::new(Entry::Missing))),
        folder.no_folder().join("chosen"),
    );
    let (sender, views) = mpsc::channel();
    let (log, codes) = log();
    let menu = Box::new(Menu(sender));
    let desk = Desk::start_every(NEVER, Arc::new(NoHub), Arc::new(autostart), menu, log).unwrap();
    let first = views.recv_timeout(WAIT).unwrap();
    desk.change_autostart();
    assert_eq!(views.recv_timeout(WAIT), Ok(first), "shown once more");
    assert_eq!(codes.recv_timeout(WAIT), Ok(AUTOSTART_UNAVAILABLE));
}
