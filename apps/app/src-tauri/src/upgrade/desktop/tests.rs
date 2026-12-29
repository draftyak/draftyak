use std::sync::mpsc::{self, RecvTimeoutError, Sender};

use tauri::test::mock_app;

use super::super::tests::{HUB, Installed, LIST, NODE, QUIET, WAIT};
use super::*;
use crate::quit::{QuitScreen, flow::Page};
use crate::shutdown::tests::Quiet;
use crate::tray::{
    resident::{Resident, System},
    tests::{FakeHub, answer, blocked, item, log as codes},
};

struct Again(Sender<()>);

impl QuitScreen for Again {
    fn show(&mut self, _page: u64, _content: &Page) -> bool {
        panic!("an update asks nobody")
    }

    fn focus(&mut self) {}

    fn close(&mut self) {}

    fn exit(&mut self, _certain: bool) {
        panic!("the app comes back")
    }

    fn restart(&mut self) {
        self.0.send(()).unwrap();
    }
}

#[test]
fn new_files_let_the_hub_finish_and_start_the_app_again_once() {
    let installed = Installed::new();
    let app = mock_app();
    app.manage(installed.start());
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let (sender, again) = mpsc::channel();
    let system = System {
        menu: None,
        screen: Box::new(Again(sender)),
        power: Box::new(Quiet),
        autostart: blocked(),
        log: codes().0,
        closing: Box::new(|| {}),
        woken: Box::new(|| {}),
    };
    app.manage(Arc::new(Resident::start(hub.clone(), system).unwrap()));
    watch(app.handle());
    assert_eq!(again.recv_timeout(QUIET), Err(RecvTimeoutError::Timeout));

    installed.put(2, [NODE, HUB, LIST, "draftyak"]);
    assert_eq!(again.recv_timeout(WAIT), Ok(()));
    let more = again.recv_timeout(WAIT);
    assert_eq!(more, Err(RecvTimeoutError::Disconnected), "Quit is over");
    let calls = hub.calls.lock().unwrap();
    let stops = calls.iter().filter(|call| call.starts_with("stop"));
    assert_eq!(stops.collect::<Vec<_>>(), ["stop 10"]);
}
