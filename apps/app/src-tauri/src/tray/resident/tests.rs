use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use super::{Resident, System};
use crate::power::{KeptAwake, PowerFailure, PowerLayer};
use crate::quit::QuitScreen;
use crate::quit::flow::Page;
use crate::tray::hub::{HubEvents, HubState};
use crate::tray::tests::{FakeHub, Menu, NoHub, answer, blocked, item, log};
use crate::tray::view::View;

const WAIT: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(200);

struct NoScreen;

impl QuitScreen for NoScreen {
    fn show(&mut self, _page: u64, _content: &Page) -> bool {
        false
    }

    fn focus(&mut self) {}

    fn close(&mut self) {}

    fn exit(&mut self, _certain: bool) {}

    fn restart(&mut self) {}
}

/// Says `held` and `let go`, and hands over what the system calls after a wake.
struct FakePower {
    did: Sender<&'static str>,
    wake: Sender<Box<dyn Fn() + Send + Sync>>,
    /// Whether a hold is confirmed, or why there is none.
    gives: Result<bool, PowerFailure>,
}

struct Hold(Sender<&'static str>);

impl Drop for Hold {
    fn drop(&mut self) {
        let _ = self.0.send("let go");
    }
}

impl PowerLayer for FakePower {
    fn hold(&mut self) -> Result<KeptAwake, PowerFailure> {
        let confirmed = self.gives?;
        let _ = self.did.send("held");
        Ok(KeptAwake {
            guard: Box::new(Hold(self.did.clone())),
            confirmed,
        })
    }

    fn listen(&mut self, resumed: Box<dyn Fn() + Send + Sync>) -> Result<(), PowerFailure> {
        let _ = self.wake.send(resumed);
        Ok(())
    }
}

struct Around {
    resident: Resident,
    views: Receiver<View>,
    power: Receiver<&'static str>,
    wake: Receiver<Box<dyn Fn() + Send + Sync>>,
    codes: Receiver<&'static str>,
    woken: Receiver<()>,
}

fn resident(hub: Arc<FakeHub>, gives: Result<bool, PowerFailure>) -> Around {
    let (menu, views) = mpsc::channel();
    let (did, power) = mpsc::channel();
    let (sender, wake) = mpsc::channel();
    let (log, codes) = log();
    let (woke, woken) = mpsc::channel();
    let system = System {
        menu: Some(Box::new(Menu(menu))),
        screen: Box::new(NoScreen),
        power: Box::new(FakePower {
            did,
            wake: sender,
            gives,
        }),
        autostart: blocked(),
        log,
        closing: Box::new(|| {}),
        woken: Box::new(move || {
            let _ = woke.send(());
        }),
    };
    let around = Around {
        resident: Resident::start(hub, system).unwrap(),
        views,
        power,
        wake,
        codes,
        woken,
    };
    around.views.recv_timeout(WAIT).unwrap();
    around.views.recv_timeout(WAIT).unwrap();
    around
}

#[test]
fn the_hubs_frames_hold_the_computer_awake_until_that_hub_ends() {
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let around = resident(hub.clone(), Ok(true));
    let power = || around.power.recv_timeout(WAIT);
    let events: &dyn HubEvents = &around.resident;
    events.keep_awake(1, Some(u64::MAX));
    assert_eq!(power(), Ok("held"));
    events.keep_awake(1, None);
    assert_eq!(power(), Ok("let go"));
    events.keep_awake(1, Some(u64::MAX));
    assert_eq!(power(), Ok("held"));
    *hub.state.lock().unwrap() = HubState::Starting;
    events.exited(1);
    assert_eq!(power(), Ok("let go"));
    let shown = around.views.recv_timeout(WAIT).unwrap();
    assert_eq!(shown.status, "DraftYak is starting");
    events.keep_awake(2, Some(u64::MAX));
    assert_eq!(power(), Ok("held"), "the next start asks again");

    around.resident.end_now();
    assert_eq!(power(), Ok("let go"));
    assert_eq!(hub.calls.lock().unwrap().last().unwrap(), "stop 4");
    events.keep_awake(2, Some(u64::MAX));
    assert!(around.power.recv_timeout(QUIET).is_err());
}

#[test]
fn a_refused_or_unconfirmed_hold_is_logged_shown_and_harmless() {
    for (gives, code) in [
        (Err(PowerFailure::Refused), "KEEP_AWAKE_REFUSED"),
        (Ok(false), "KEEP_AWAKE_UNCONFIRMED"),
    ] {
        let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
        let around = resident(hub.clone(), gives);
        around.resident.keep_awake(1, Some(u64::MAX));
        assert_eq!(around.codes.recv_timeout(WAIT), Ok(code));
        let status = || around.views.recv_timeout(WAIT).unwrap().status;
        assert_eq!(status(), "This computer may sleep before a scheduled send");
        hub.answer(&answer('b', &[], 0, 0));
        around.resident.changed();
        let shown = around.views.recv_timeout(WAIT).unwrap();
        assert_eq!(shown.next, "No scheduled sends", "the app goes on");
    }
}

#[test]
fn a_wake_tells_a_running_hub_at_once_and_reads_it_again() {
    let hub = FakeHub::new(&answer('a', &[], 0, 0));
    let around = resident(hub.clone(), Ok(true));
    let wake = around.wake.recv_timeout(WAIT).unwrap();
    hub.answer(&answer('b', &[item(0)], 1, 0));
    hub.calls.lock().unwrap().clear();
    wake();
    let shown = around.views.recv_timeout(WAIT).unwrap();
    assert!(shown.next.contains("person0"));
    assert_eq!(*hub.calls.lock().unwrap(), ["resumed", "summary"]);
    assert_eq!(around.woken.try_iter().count(), 1);

    *hub.state.lock().unwrap() = HubState::Starting;
    hub.calls.lock().unwrap().clear();
    wake();
    around.views.recv_timeout(WAIT).unwrap();
    assert!(
        hub.calls.lock().unwrap().is_empty(),
        "a hub that starts looks at its clock anyway"
    );
}

#[test]
fn an_app_without_a_tray_still_quits_and_holds() {
    let (did, power) = mpsc::channel();
    let system = System {
        menu: None,
        screen: Box::new(NoScreen),
        power: Box::new(FakePower {
            did,
            wake: mpsc::channel().0,
            gives: Ok(true),
        }),
        autostart: blocked(),
        log: log().0,
        closing: Box::new(|| {}),
        woken: Box::new(|| {}),
    };
    let resident = Resident::start(Arc::new(NoHub), system).unwrap();
    assert!(!resident.has_tray && !resident.quit.guards());
    resident.keep_awake(1, Some(u64::MAX));
    assert_eq!(power.recv_timeout(WAIT), Ok("held"));
    resident.end_now();
    assert_eq!(power.recv_timeout(WAIT), Ok("let go"));
}
