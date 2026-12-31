use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use super::{DRAIN, Ending, HUB_STOP_UNCONFIRMED, SESSION_DRAIN};
use crate::power::rule::Ended;
use crate::power::{KeptAwake, Power, PowerFailure, PowerLayer, PowerReport};
use crate::tray::hub::{HUB_UNAVAILABLE, HubLink, HubState};
use crate::tray::tests::NoHub;

const WAIT: Duration = Duration::from_secs(10);

pub(crate) struct Quiet;

impl PowerLayer for Quiet {
    fn hold(&mut self) -> Result<KeptAwake, PowerFailure> {
        Ok(KeptAwake {
            guard: Box::new(()),
            confirmed: true,
        })
    }

    fn listen(&mut self, _resumed: Box<dyn Fn() + Send + Sync>) -> Result<(), PowerFailure> {
        Ok(())
    }
}

pub(crate) fn power() -> (Arc<Power>, Receiver<PowerReport>) {
    let (sender, reports) = mpsc::channel();
    let power = Power::start(Box::new(Quiet), move |report| {
        let _ = sender.send(report);
    });
    (Arc::new(power.unwrap()), reports)
}

/// A hub that stops when the test says so.
pub(crate) struct Slow {
    started: Mutex<Sender<Duration>>,
    finish: Mutex<Receiver<Result<(), &'static str>>>,
    stops: AtomicU32,
}

impl HubLink for Slow {
    fn state(&self) -> HubState {
        HubState::Running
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

    fn stop(&self, drain: Duration) -> Result<(), &'static str> {
        self.stops.fetch_add(1, Ordering::SeqCst);
        self.started.lock().unwrap().send(drain).unwrap();
        self.finish.lock().unwrap().recv().unwrap_or(Ok(()))
    }
}

type Finish = Sender<Result<(), &'static str>>;

pub(crate) fn slow() -> (Arc<Slow>, Receiver<Duration>, Finish) {
    let (started, starts) = mpsc::channel();
    let (finish, finished) = mpsc::channel();
    let hub = Slow {
        started: Mutex::new(started),
        finish: Mutex::new(finished),
        stops: AtomicU32::new(0),
    };
    (Arc::new(hub), starts, finish)
}

#[test]
fn every_way_out_at_once_stops_the_hub_once_and_then_ends_the_hold() {
    let (hub, starts, finish) = slow();
    let (power, reports) = power();
    let (own, closed) = (hub.clone(), Arc::new(AtomicU32::new(0)));
    let closing = closed.clone();
    let ending = Ending::new(hub.clone(), power.clone()).first(Box::new(move || {
        assert_eq!(own.stops.load(Ordering::SeqCst), 0);
        closing.fetch_add(1, Ordering::SeqCst);
    }));
    let ending = Arc::new(ending);
    power.keep_awake(1, Some(u64::MAX));
    assert_eq!(reports.recv_timeout(WAIT), Ok(PowerReport::Held));

    let ways: Vec<_> = [DRAIN, SESSION_DRAIN, SESSION_DRAIN]
        .into_iter()
        .map(|drain| {
            let ending = ending.clone();
            thread::spawn(move || ending.run(drain))
        })
        .collect();
    starts.recv_timeout(WAIT).unwrap();
    assert!(
        reports.try_recv().is_err(),
        "a running send still holds the computer awake"
    );
    finish.send(Err("HUB_KILLED")).unwrap();
    for way in ways {
        assert_eq!(way.join().unwrap(), Err("HUB_KILLED"));
    }
    assert_eq!(hub.stops.load(Ordering::SeqCst), 1);
    assert_eq!(
        reports.recv_timeout(WAIT),
        Ok(PowerReport::Ended(Ended::Quit))
    );
    assert_eq!(ending.run(DRAIN), Err("HUB_KILLED"));
    assert_eq!(hub.stops.load(Ordering::SeqCst), 1);
    assert_eq!(closed.load(Ordering::SeqCst), 1);
}

#[test]
fn a_hub_that_never_answers_cannot_keep_the_app_open() {
    let (hub, starts, _finish) = slow();
    let (power, reports) = power();
    power.keep_awake(1, Some(u64::MAX));
    assert_eq!(reports.recv_timeout(WAIT), Ok(PowerReport::Held));
    let ending = Ending::new(hub, power);
    assert_eq!(ending.run(Duration::ZERO), Err(HUB_STOP_UNCONFIRMED));
    assert_eq!(starts.recv_timeout(WAIT), Ok(Duration::ZERO));
    assert_eq!(
        reports.recv_timeout(WAIT),
        Ok(PowerReport::Ended(Ended::Quit))
    );
}

#[test]
fn an_app_without_a_hub_ends_at_once() {
    let (power, _reports) = power();
    assert_eq!(Ending::new(Arc::new(NoHub), power).run(DRAIN), Ok(()));
}
