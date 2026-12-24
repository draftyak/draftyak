use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::rule::{Ended, HoldRule, LONGEST_HOLD, Moment, Step};
use super::{Power, PowerFailure, PowerLayer, PowerReport};

const WAIT: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(200);
const MINUTE: u64 = 60_000;

fn at(wall_ms: u64, running_ms: u64) -> Moment {
    Moment {
        wall_ms,
        running: Duration::from_millis(running_ms),
    }
}

#[test]
fn a_frame_holds_until_the_null_frame_and_a_later_one_only_moves_the_end() {
    let mut rule = HoldRule::default();
    let now = at(1_000_000, 0);
    assert_eq!(rule.keep_awake(1, None, now), Step::Nothing);
    assert_eq!(
        rule.keep_awake(1, Some(1_000_000 + MINUTE), now),
        Step::Hold
    );
    assert_eq!(
        rule.keep_awake(1, Some(1_000_000 + 2 * MINUTE), now),
        Step::Nothing
    );
    assert_eq!(
        rule.check(at(1_000_000 + MINUTE + 1, MINUTE + 1)),
        Step::Nothing
    );
    assert_eq!(
        rule.keep_awake(1, None, now),
        Step::Release(Ended::NotNeeded)
    );
    assert_eq!(rule.keep_awake(1, None, now), Step::Nothing);
    assert_eq!(rule.left(now), None);
}

#[test]
fn a_hold_ends_at_its_deadline_and_a_past_deadline_never_starts_one() {
    let mut rule = HoldRule::default();
    assert_eq!(
        rule.keep_awake(1, Some(5_000), at(5_000, 0)),
        Step::Nothing,
        "already over"
    );
    assert_eq!(rule.keep_awake(1, Some(8_000), at(5_000, 0)), Step::Hold);
    assert_eq!(rule.check(at(7_999, 2_999)), Step::Nothing);
    assert_eq!(rule.left(at(7_999, 2_999)), Some(Duration::from_millis(1)));
    assert_eq!(rule.check(at(8_000, 3_000)), Step::Release(Ended::Deadline));
    assert_eq!(
        rule.keep_awake(1, Some(9_000), at(8_000, 3_000)),
        Step::Hold
    );
    assert_eq!(
        rule.keep_awake(1, Some(8_000), at(8_500, 3_500)),
        Step::Release(Ended::Deadline),
        "a frame whose time is over ends the hold"
    );
}

#[test]
fn turning_the_wall_clock_either_way_cannot_stretch_a_hold() {
    let hold = || {
        let mut rule = HoldRule::default();
        let started = rule.keep_awake(1, Some(100 * MINUTE), at(90 * MINUTE, 0));
        assert_eq!(started, Step::Hold);
        rule
    };
    let mut back = hold();
    assert_eq!(back.check(at(MINUTE, 10 * MINUTE - 1)), Step::Nothing);
    assert_eq!(
        back.check(at(MINUTE, 10 * MINUTE)),
        Step::Release(Ended::Deadline)
    );
    let mut forward = hold();
    assert_eq!(
        forward.check(at(200 * MINUTE, 1)),
        Step::Release(Ended::Deadline)
    );
}

#[test]
fn a_frame_can_ask_for_no_more_than_one_lateness_window() {
    for until in [u64::MAX, 10 * LONGEST_HOLD.as_millis() as u64] {
        let mut rule = HoldRule::default();
        assert_eq!(rule.keep_awake(1, Some(until), at(1_000, 0)), Step::Hold);
        assert_eq!(rule.left(at(1_000, 0)), Some(LONGEST_HOLD));
    }
}

#[test]
fn only_the_running_hub_holds_and_its_next_start_holds_again() {
    let mut rule = HoldRule::default();
    let now = at(0, 0);
    assert_eq!(rule.keep_awake(3, Some(MINUTE), now), Step::Hold);
    assert_eq!(rule.hub_exited(2), Step::Nothing, "an earlier start");
    assert_eq!(rule.hub_exited(3), Step::Release(Ended::HubExited));
    for late in [2, 3] {
        assert_eq!(rule.keep_awake(late, Some(MINUTE), now), Step::Nothing);
    }
    assert_eq!(rule.left(now), None);
    assert_eq!(rule.keep_awake(4, Some(MINUTE), now), Step::Hold);
    assert_eq!(rule.keep_awake(3, None, now), Step::Nothing, "a late null");
    assert!(rule.left(now).is_some());
}

#[test]
fn a_hold_the_system_did_not_give_is_asked_for_again_by_the_next_frame() {
    let mut rule = HoldRule::default();
    let now = at(0, 0);
    assert_eq!(rule.keep_awake(1, Some(MINUTE), now), Step::Hold);
    rule.not_held();
    assert_eq!(rule.keep_awake(1, Some(MINUTE), now), Step::Hold);
}

#[test]
fn quitting_ends_the_hold_and_later_frames_cannot_start_one() {
    let mut rule = HoldRule::default();
    let now = at(0, 0);
    assert_eq!(rule.keep_awake(1, Some(MINUTE), now), Step::Hold);
    assert_eq!(rule.quit(), Step::Release(Ended::Quit));
    for run in [1, 2] {
        assert_eq!(rule.keep_awake(run, Some(MINUTE), now), Step::Nothing);
    }
    assert_eq!(rule.quit(), Step::Nothing);
}

type Wake = Box<dyn Fn() + Send + Sync>;

/// A system that writes down each hold's start and end, and can refuse.
#[derive(Default)]
struct Fake {
    calls: Arc<Mutex<Vec<&'static str>>>,
    wake: Arc<Mutex<Option<Wake>>>,
    refuse: Arc<Mutex<Option<PowerFailure>>>,
    deaf: bool,
}

struct Held(Arc<Mutex<Vec<&'static str>>>);

impl Drop for Held {
    fn drop(&mut self) {
        self.0.lock().unwrap().push("release");
    }
}

impl PowerLayer for Fake {
    fn hold(&mut self) -> Result<Box<dyn Send>, PowerFailure> {
        if let Some(failure) = *self.refuse.lock().unwrap() {
            return Err(failure);
        }
        self.calls.lock().unwrap().push("hold");
        Ok(Box::new(Held(self.calls.clone())))
    }

    fn listen(&mut self, resumed: Wake) -> Result<(), PowerFailure> {
        if self.deaf {
            return Err(PowerFailure::Unavailable);
        }
        *self.wake.lock().unwrap() = Some(resumed);
        Ok(())
    }
}

fn start(fake: Fake) -> (Power, Receiver<PowerReport>) {
    let (sender, reports) = mpsc::channel();
    let power = Power::start(Box::new(fake), move |report| {
        let _ = sender.send(report);
    })
    .unwrap();
    (power, reports)
}

fn soon(milliseconds: u64) -> Option<u64> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    Some(now.as_millis() as u64 + milliseconds)
}

#[test]
fn a_hold_is_given_back_at_the_deadline_the_hubs_exit_the_null_frame_and_quit() {
    let fake = Fake::default();
    let calls = fake.calls.clone();
    let (power, reports) = start(fake);
    let next = || reports.recv_timeout(WAIT).unwrap();

    // A deadline this near can pass before a busy computer gets to the frame.
    let mut near = (0..5).map(|_| {
        power.keep_awake(1, soon(300));
        reports.recv_timeout(Duration::from_secs(2))
    });
    assert_eq!(near.find(Result::is_ok), Some(Ok(PowerReport::Held)));
    assert_eq!(next(), PowerReport::Ended(Ended::Deadline));
    power.keep_awake(1, soon(60_000));
    assert_eq!(next(), PowerReport::Held);
    power.keep_awake(1, None);
    assert_eq!(next(), PowerReport::Ended(Ended::NotNeeded));
    power.keep_awake(1, soon(60_000));
    assert_eq!(next(), PowerReport::Held);
    power.hub_exited(1);
    assert_eq!(next(), PowerReport::Ended(Ended::HubExited));
    power.keep_awake(2, soon(60_000));
    assert_eq!(next(), PowerReport::Held);
    power.quit();
    assert_eq!(
        calls.lock().unwrap().as_slice(),
        ["hold", "release"].repeat(4)
    );
    assert_eq!(next(), PowerReport::Ended(Ended::Quit));

    power.keep_awake(3, soon(60_000));
    power.quit();
    assert_eq!(calls.lock().unwrap().len(), 8, "nothing holds after Quit");
}

#[test]
fn dropping_the_owner_gives_the_hold_back() {
    let fake = Fake::default();
    let calls = fake.calls.clone();
    let (power, reports) = start(fake);
    power.keep_awake(1, soon(60_000));
    assert_eq!(reports.recv_timeout(WAIT), Ok(PowerReport::Held));
    drop(power);
    assert_eq!(calls.lock().unwrap().as_slice(), ["hold", "release"]);
}

#[test]
fn a_refusal_is_reported_and_the_next_frame_tries_again() {
    let fake = Fake::default();
    let refuse = fake.refuse.clone();
    let (power, reports) = start(fake);
    let next = || reports.recv_timeout(WAIT).unwrap();
    for (failure, code) in [
        (PowerFailure::Refused, "KEEP_AWAKE_REFUSED"),
        (PowerFailure::Unavailable, "KEEP_AWAKE_UNAVAILABLE"),
    ] {
        *refuse.lock().unwrap() = Some(failure);
        power.keep_awake(1, soon(60_000));
        let report = next();
        assert_eq!(report, PowerReport::NotHeld(failure));
        assert_eq!(report.failure_code(), Some(code));
    }
    *refuse.lock().unwrap() = None;
    power.keep_awake(1, soon(60_000));
    assert_eq!(next(), PowerReport::Held);
}

#[test]
fn each_wake_is_reported_once_with_or_without_a_hold() {
    let fake = Fake::default();
    let wake = fake.wake.clone();
    let (power, reports) = start(fake);
    power.keep_awake(1, soon(60_000));
    assert_eq!(reports.recv_timeout(WAIT), Ok(PowerReport::Held));
    let wakes = || (wake.lock().unwrap().as_ref().unwrap())();
    wakes();
    assert_eq!(reports.recv_timeout(WAIT), Ok(PowerReport::Resumed));
    assert!(reports.recv_timeout(QUIET).is_err());
    power.quit();
    assert_eq!(
        reports.recv_timeout(WAIT),
        Ok(PowerReport::Ended(Ended::Quit))
    );
    wakes();
    // Quit answers before the thread has quite ended.
    assert_eq!(
        reports.recv_timeout(WAIT),
        Err(RecvTimeoutError::Disconnected)
    );
}

#[test]
fn without_a_resume_listener_keep_awake_still_works() {
    let (power, reports) = start(Fake {
        deaf: true,
        ..Fake::default()
    });
    let report = reports.recv_timeout(WAIT).unwrap();
    assert_eq!(report.failure_code(), Some("RESUME_LISTENER_UNAVAILABLE"));
    power.keep_awake(1, soon(60_000));
    assert_eq!(reports.recv_timeout(WAIT), Ok(PowerReport::Held));
}
