use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};

use tauri::{
    App, WebviewUrl, WebviewWindowBuilder,
    test::{MockRuntime, mock_app},
};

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

/// A watched app with an own hub, and what tells when it starts again.
struct Watched {
    app: App<MockRuntime>,
    hub: Arc<FakeHub>,
    again: Receiver<()>,
}

impl Watched {
    fn new(installed: &Installed, window: Option<&str>) -> Self {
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
        if let Some(label) = window {
            let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::default());
            window.build().unwrap();
        }
        watch(app.handle());
        Self { app, hub, again }
    }

    fn stops(&self) -> Vec<String> {
        let calls = self.hub.calls.lock().unwrap();
        let stops = calls.iter().filter(|call| call.starts_with("stop"));
        stops.cloned().collect()
    }
}

#[test]
fn new_files_let_the_hub_finish_and_start_the_app_again_once() {
    let installed = Installed::new();
    let watched = Watched::new(&installed, None);
    let again = &watched.again;
    assert_eq!(again.recv_timeout(QUIET), Err(RecvTimeoutError::Timeout));

    installed.put(2, [NODE, HUB, LIST, "draftyak"]);
    assert_eq!(again.recv_timeout(WAIT), Ok(()));
    let more = again.recv_timeout(WAIT);
    assert_eq!(more, Err(RecvTimeoutError::Disconnected), "Quit is over");
    assert_eq!(watched.stops(), ["stop 10"]);
}

#[test]
fn an_open_question_and_a_page_that_may_have_unsaved_text_keep_the_app() {
    let installed = Installed::new();
    let free = Watched::new(&installed, None);
    // No page of these windows gives an answer.
    let held = [TRUSTED_LABEL, MAIN_LABEL].map(|label| Watched::new(&installed, Some(label)));
    assert!(!holds_work(free.app.handle()));
    assert!(held.iter().all(|held| holds_work(held.app.handle())));

    installed.put(2, [NODE, HUB, LIST, "draftyak"]);
    assert_eq!(free.again.recv_timeout(WAIT), Ok(()));
    for held in held {
        let again = held.again.recv_timeout(QUIET);
        assert_eq!(again, Err(RecvTimeoutError::Timeout));
        assert!(held.stops().is_empty());
    }
}
