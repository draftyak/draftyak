use std::sync::{
    Arc,
    mpsc::{self, Sender},
};
use std::thread;
use std::time::Duration;

use tauri::test::mock_app;

use super::*;
use crate::native_profile::{ProfileClaim, tests::Folder};
use crate::quit::{QuitScreen, flow::Page};
use crate::shutdown::tests::Quiet;
use crate::tray::{
    resident::{Resident, System},
    tests::{FakeHub, answer, blocked, item, log},
};

const WAIT: Duration = Duration::from_secs(10);

struct Ended(Sender<bool>);

impl QuitScreen for Ended {
    fn show(&mut self, _page: u64, _content: &Page) -> bool {
        panic!("a shutdown asks nobody")
    }

    fn focus(&mut self) {}

    fn close(&mut self) {}

    fn exit(&mut self, certain: bool) {
        let _ = self.0.send(certain);
    }
}

#[test]
fn a_quiet_start_opens_nothing_and_a_shutdown_ends_the_app_with_its_hub() {
    let app = mock_app();
    assert!(!serve(app.handle(), LaunchRequest::Close), "not ready yet");
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let (sender, ended) = mpsc::channel();
    let system = System {
        menu: None,
        screen: Box::new(Ended(sender)),
        power: Box::new(Quiet),
        autostart: blocked(),
        log: log().0,
        closing: Box::new(|| {}),
        woken: Box::new(|| {}),
    };
    app.manage(Arc::new(Resident::start(hub.clone(), system).unwrap()));
    assert!(serve(app.handle(), LaunchRequest::Quiet));
    assert!(app.webview_windows().is_empty());
    assert!(serve(app.handle(), LaunchRequest::Close));
    assert_eq!(ended.recv_timeout(WAIT), Ok(true));
    assert_eq!(hub.calls.lock().unwrap().last().unwrap(), "stop 10");
}

#[test]
fn the_end_of_the_app_begins_without_waiting_for_a_further_start() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    let ((reached, asked), (release, held)) = (mpsc::channel(), mpsc::channel());
    let slow = move |_: &[u8]| {
        reached.send(()).unwrap();
        held.recv().unwrap()
    };
    let listener = owner.instance_address().unwrap().listen(slow).unwrap();
    let app = mock_app();
    app.manage(Listener(Mutex::new(Some(listener))));
    thread::scope(|scope| {
        let further = scope.spawn(|| folder.claim(&LaunchRequest::Show, WAIT));
        asked.recv_timeout(WAIT).unwrap();
        let (done, stopped) = mpsc::channel();
        let handle = app.handle().clone();
        scope.spawn(move || {
            stop_listening(&handle);
            done.send(())
        });
        let began = stopped.recv_timeout(WAIT);
        release.send(true).unwrap();
        assert_eq!(began, Ok(()));
        let further = further.join().unwrap();
        assert!(matches!(further, Ok(ProfileClaim::Forwarded)));
    });
    let late = folder.claim(&LaunchRequest::Show, Duration::ZERO);
    assert_eq!(late.err(), Some("DESKTOP_PROFILE_IN_USE"));
    on_event(app.handle(), &RunEvent::Exit);
    owner.dispose().unwrap();
}
