use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// The limits of supervision. The default is what the app uses.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Policy {
    /// How long a started hub may take until it opens its store.
    pub start_within: Duration,
    /// How long it may then take until it is ready, and how much longer for each MiB in its store:
    /// it checks all of it, and copies it before an upgrade.
    pub open_within: Duration,
    pub open_per_mib: Duration,
    pub health_every: Duration,
    pub health_timeout: Duration,
    /// This many failed checks in a row replace the hub.
    pub health_misses: u32,
    pub first_wait: Duration,
    pub longest_wait: Duration,
    pub restarts: usize,
    pub restart_window: Duration,
    /// A hub that was ready for this long starts again after the first wait.
    pub stable_after: Duration,
    pub stop_within: Duration,
    pub end_within: Duration,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            start_within: Duration::from_secs(30),
            open_within: Duration::from_secs(600),
            // What an old hard disk needs when it has to look for each page of 4 KiB.
            open_per_mib: Duration::from_secs(3),
            health_every: Duration::from_secs(10),
            health_timeout: Duration::from_secs(2),
            health_misses: 3,
            first_wait: Duration::from_secs(1),
            longest_wait: Duration::from_secs(60),
            restarts: 5,
            restart_window: Duration::from_secs(300),
            stable_after: Duration::from_secs(60),
            stop_within: Duration::from_secs(10),
            end_within: Duration::from_secs(5),
        }
    }
}

impl Policy {
    pub(super) fn opens_within(&self, store_bytes: u64) -> Duration {
        const MIB: u64 = 1024 * 1024;
        let mibs = u32::try_from(store_bytes.div_ceil(MIB)).unwrap_or(u32::MAX);
        self.open_within
            .saturating_add(self.open_per_mib.saturating_mul(mibs))
    }
}

pub(super) struct Restarts {
    policy: Policy,
    recent: VecDeque<Instant>,
    in_a_row: u32,
    since_ready: usize,
}

impl Restarts {
    pub(super) fn new(policy: Policy) -> Self {
        Self {
            policy,
            recent: VecDeque::new(),
            in_a_row: 0,
            since_ready: 0,
        }
    }

    /// How long to wait before the next start, or `None` when the hub failed too often: in a short
    /// time, or without getting ready in between, however long it tried.
    pub(super) fn next(&mut self, now: Instant, ready_for: Duration) -> Option<Duration> {
        if ready_for >= self.policy.stable_after {
            self.in_a_row = 0;
        }
        if !ready_for.is_zero() {
            self.since_ready = 0;
        }
        self.recent
            .retain(|restart| now.duration_since(*restart) < self.policy.restart_window);
        if self.recent.len().max(self.since_ready) >= self.policy.restarts {
            return None;
        }
        self.recent.push_back(now);
        self.since_ready += 1;
        let doubled = self
            .policy
            .first_wait
            .saturating_mul(2u32.saturating_pow(self.in_a_row));
        self.in_a_row = self.in_a_row.saturating_add(1);
        Some(doubled.min(self.policy.longest_wait))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: Duration = Duration::from_secs(1);

    #[test]
    fn the_app_uses_these_limits() {
        let expected = Policy {
            start_within: 30 * SECOND,
            open_within: 600 * SECOND,
            open_per_mib: 3 * SECOND,
            health_every: 10 * SECOND,
            health_timeout: 2 * SECOND,
            health_misses: 3,
            first_wait: SECOND,
            longest_wait: 60 * SECOND,
            restarts: 5,
            restart_window: 300 * SECOND,
            stable_after: 60 * SECOND,
            stop_within: 10 * SECOND,
            end_within: 5 * SECOND,
        };
        assert_eq!(Policy::default(), expected);
    }

    #[test]
    fn a_hub_with_a_larger_store_may_open_it_for_longer() {
        const MIB: u64 = 1024 * 1024;
        let policy = Policy::default();
        for (store_bytes, seconds) in [
            (0, 600),
            (1, 603),
            (MIB, 603),
            (100 * MIB, 900),
            (2048 * MIB, 6744),
        ] {
            assert_eq!(policy.opens_within(store_bytes), seconds * SECOND);
        }
        assert!(policy.opens_within(u64::MAX) > policy.opens_within(2048 * MIB));
    }

    #[test]
    fn five_quick_restarts_wait_longer_each_time_and_a_sixth_is_refused() {
        let mut restarts = Restarts::new(Policy::default());
        let mut now = Instant::now();
        for seconds in [1, 2, 4, 8, 16] {
            let wait = restarts.next(now, Duration::ZERO).expect("a restart");
            assert_eq!(wait, seconds * SECOND);
            now += wait;
        }
        assert_eq!(restarts.next(now, Duration::ZERO), None);
    }

    #[test]
    fn a_restart_counts_for_exactly_five_minutes() {
        let policy = Policy::default();
        let mut restarts = Restarts::new(policy);
        let first = Instant::now();
        for _ in 0..policy.restarts {
            assert!(restarts.next(first, SECOND).is_some());
        }
        let window = policy.restart_window;
        assert_eq!(restarts.next(first + window - SECOND, SECOND), None);
        assert!(restarts.next(first + window, SECOND).is_some());
    }

    #[test]
    fn a_hub_that_never_gets_ready_has_five_restarts_however_long_they_take() {
        let policy = Policy::default();
        let mut restarts = Restarts::new(policy);
        let mut now = Instant::now();
        for _ in 0..policy.restarts {
            assert!(restarts.next(now, Duration::ZERO).is_some());
            now += policy.restart_window;
        }
        assert_eq!(restarts.next(now, Duration::ZERO), None);
        assert!(restarts.next(now, SECOND).is_some(), "it was ready again");
    }

    #[test]
    fn the_wait_stops_growing_at_one_minute() {
        let mut restarts = Restarts::new(Policy::default());
        let mut now = Instant::now();
        let mut waits = Vec::new();
        for _ in 0..40 {
            waits.push(restarts.next(now, 59 * SECOND).expect("a spaced restart"));
            now += 61 * SECOND;
        }
        assert_eq!(waits[5..8], [32 * SECOND, 60 * SECOND, 60 * SECOND]);
        assert_eq!(waits.iter().max(), Some(&(60 * SECOND)));
    }

    #[test]
    fn a_stable_hub_restarts_quickly_again_but_still_counts() {
        let policy = Policy::default();
        let mut restarts = Restarts::new(policy);
        let now = Instant::now();
        for ready_for in [Duration::ZERO, Duration::ZERO, policy.stable_after] {
            restarts.next(now, ready_for).expect("a restart");
        }
        assert_eq!(restarts.next(now, policy.stable_after), Some(SECOND));
        assert_eq!(restarts.next(now, Duration::ZERO), Some(2 * SECOND));
        assert_eq!(restarts.next(now, policy.stable_after), None);
    }
}
