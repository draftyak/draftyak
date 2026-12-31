//! When the computer must stay awake. It makes no system call: the caller carries out each step.

use std::mem;
use std::time::Duration;

/// Five minutes before a send until the end of the longest lateness window. A frame that asks for
/// more is cut to this.
pub const LONGEST_HOLD: Duration = Duration::from_secs(5 * 60 + 24 * 60 * 60);

/// One moment on both clocks: the wall clock the hub's `untilMs` is on, and one that only runs
/// forward, so turning the wall clock back can't stretch a hold.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Moment {
    pub wall_ms: u64,
    pub running: Duration,
}

/// Why a hold ended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Ended {
    /// The hub has no send left that needs it.
    NotNeeded,
    Deadline,
    HubExited,
    Quit,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Nothing,
    Hold,
    Release(Ended),
}

/// Every start of the hub is a new, higher `run`, so a late frame of an earlier one is ignored.
#[derive(Debug, Default)]
pub struct HoldRule {
    run: u64,
    exited: bool,
    ends: Option<Moment>,
    unconfirmed: bool,
    quitting: bool,
}

impl HoldRule {
    /// The hub's `keepAwake` frame.
    pub fn keep_awake(&mut self, run: u64, until_ms: Option<u64>, now: Moment) -> Step {
        if self.quitting || run < self.run || (run == self.run && self.exited) {
            return Step::Nothing;
        }
        self.run = run;
        self.exited = false;
        let Some(until_ms) = until_ms else {
            return self.end(Ended::NotNeeded);
        };
        let left = Duration::from_millis(until_ms.saturating_sub(now.wall_ms)).min(LONGEST_HOLD);
        if left.is_zero() {
            return self.end(Ended::Deadline);
        }
        let ends = Moment {
            wall_ms: now.wall_ms.saturating_add(left.as_millis() as u64),
            running: now.running.saturating_add(left),
        };
        let again = mem::take(&mut self.unconfirmed);
        match self.ends.replace(ends) {
            Some(_) if !again => Step::Nothing,
            _ => Step::Hold,
        }
    }

    /// The hold may not keep the computer awake; the hub's next frame asks again.
    pub fn unconfirmed(&mut self) {
        self.unconfirmed = true;
    }

    /// The system didn't hold; the hub's next frame asks again.
    pub fn not_held(&mut self) {
        self.ends = None;
    }

    pub fn hub_exited(&mut self, run: u64) -> Step {
        if run < self.run {
            return Step::Nothing;
        }
        self.run = run;
        self.exited = true;
        self.end(Ended::HubExited)
    }

    pub fn check(&mut self, now: Moment) -> Step {
        match self.left(now) {
            Some(left) if left.is_zero() => self.end(Ended::Deadline),
            _ => Step::Nothing,
        }
    }

    /// No later frame holds again.
    pub fn quit(&mut self) -> Step {
        self.quitting = true;
        self.end(Ended::Quit)
    }

    /// How long the current hold may still last, by the clock that ends it first.
    pub fn left(&self, now: Moment) -> Option<Duration> {
        self.ends.map(|ends| {
            Duration::from_millis(ends.wall_ms.saturating_sub(now.wall_ms))
                .min(ends.running.saturating_sub(now.running))
        })
    }

    fn end(&mut self, why: Ended) -> Step {
        match self.ends.take() {
            Some(_) => Step::Release(why),
            None => Step::Nothing,
        }
    }
}
