use std::sync::{
    Arc,
    mpsc::{self, Sender},
};
use std::time::Duration;

use tauri::test::mock_app;

use super::*;
use crate::quit::{QuitScreen, flow::Page};
use crate::shutdown::tests::Quiet;
use crate::tray::{
    resident::{Resident, System},
    tests::{FakeHub, answer, blocked, item, log},
};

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
    assert_eq!(ended.recv_timeout(Duration::from_secs(10)), Ok(true));
    assert_eq!(hub.calls.lock().unwrap().last().unwrap(), "stop 10");
}
