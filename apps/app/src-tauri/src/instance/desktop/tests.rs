use std::fs;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

use draftyak_protocol::sign::base64url_encode;
use draftyak_transport::key_store::{StoreError, testing::TestStore};
use serde_json::json;
use tauri::{WebviewUrl, WebviewWindowBuilder, async_runtime, test::mock_app};

use super::*;
use crate::autostart;
use crate::clipboard::tests::Board;
use crate::native_profile::{ProfileClaim, tests::Folder};
use crate::pairing::{Connector, Now, Setup, Surroundings, intake::Intake};
use crate::quit::{QuitScreen, flow::Page};
use crate::shell::OpeningMain;
use crate::shutdown::tests::{Quiet, slow};
use crate::shutdown_hub::WITHIN;
use crate::transport_adapter::tests::{DEVICE, PROFILE, hub::HubKey, opened};
use crate::tray::{
    resident::{Resident, System},
    tests::{FakeHub, answer, blocked, item, log},
};
use crate::trust::HubTrust;
use crate::window_security::MAIN_LABEL;

const WAIT: Duration = Duration::from_secs(10);

struct Ended(Box<dyn FnMut(bool) + Send>);

impl QuitScreen for Ended {
    fn show(&mut self, _page: u64, _content: &Page) -> bool {
        panic!("a shutdown asks nobody")
    }

    fn focus(&mut self) {}

    fn close(&mut self) {}

    fn exit(&mut self, certain: bool) {
        (self.0)(certain);
    }

    fn restart(&mut self) {
        panic!("a shutdown is an end")
    }
}

fn system(exit: impl FnMut(bool) + Send + 'static) -> System {
    System {
        menu: None,
        screen: Box::new(Ended(Box::new(exit))),
        power: Box::new(Quiet),
        autostart: blocked(),
        log: log().0,
        closing: Box::new(|| {}),
        woken: Box::new(|| {}),
    }
}

#[test]
fn a_quiet_start_opens_nothing_and_a_shutdown_ends_the_app_with_its_hub() {
    let app = mock_app();
    assert!(!serve(app.handle(), LaunchRequest::Close), "not ready yet");
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let (sender, ended) = mpsc::channel();
    let system = system(move |certain| sender.send(certain).unwrap());
    app.manage(Arc::new(Resident::start(hub.clone(), system).unwrap()));
    assert!(serve(app.handle(), LaunchRequest::Quiet));
    assert!(app.webview_windows().is_empty());
    assert!(serve(app.handle(), LaunchRequest::Close));
    assert_eq!(ended.recv_timeout(WAIT), Ok(true));
    assert_eq!(hub.calls.lock().unwrap().last().unwrap(), "stop 10");
}

#[test]
fn a_shutdown_waits_for_the_hubs_work_but_not_for_a_hub_that_hangs() {
    for finishes in [true, false] {
        let folder = Folder::new("");
        let mut owner = folder.hold();
        let app = mock_app();
        listen(app.handle(), &owner);
        let (hub, stops, finish) = slow();
        let (sender, ended) = mpsc::channel();
        let handle = app.handle().clone();
        // The end of the app, as the event loop goes through it.
        let system = system(move |certain| {
            sender.send(certain).unwrap();
            on_event(&handle, &RunEvent::Exit);
            owner.dispose().unwrap();
        });
        app.manage(Arc::new(Resident::start(hub, system).unwrap()));
        thread::scope(|scope| {
            let shutdown = scope.spawn(|| folder.close(WITHIN));
            assert_eq!(stops.recv_timeout(WAIT), Ok(DRAIN));
            thread::sleep(Duration::from_millis(500));
            assert!(!shutdown.is_finished());
            if finishes {
                finish.send(Ok(())).unwrap();
            }
            assert_eq!(shutdown.join().unwrap(), Ok(()));
        });
        assert_eq!(ended.try_recv(), Ok(finishes));
        assert!(stops.try_recv().is_err(), "the hub is asked once");
    }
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

/// A computer whose hub is on another one.
struct Elsewhere(HubTrust);

impl Surroundings for Elsewhere {
    fn runs_a_hub(&self) -> bool {
        false
    }

    fn trust(&self) -> Option<HubTrust> {
        Some(self.0.clone())
    }

    fn open(&self) {}

    fn refusal(&self) -> Option<StoreError> {
        None
    }

    fn changed(&self) {}
}

#[test]
fn a_further_start_asks_at_once_whether_the_hub_has_confirmed_this_computer() {
    const NOW: u64 = 1_792_342_800_000;
    const HOUR: Duration = Duration::from_secs(3600);
    let (folder, key) = (autostart::tests::Folder::new(), HubKey::new());
    let not_yet = json!({ "text": json!({
        "capabilities": [], "confirmed": false, "deviceId": DEVICE, "epoch": 3,
        "testUpstreams": false,
    }).to_string() });
    let (hub, connector) = async_runtime::block_on(async {
        let trust = opened(&TestStore::new(), PROFILE).await;
        let keys = trust.begin_pairing(key.pin()).await.unwrap();
        let hub = key.serve(keys.transport_spki_hash(), json!([not_yet, not_yet]));
        let waiting = json!({
            "hub": base64url_encode(&key.pin()), "device": DEVICE, "epoch": 3,
            "addresses": [hub.address], "untilMs": NOW + HOUR.as_millis() as u64,
        });
        let kept = json!({ "v": 1, "floorMs": 0, "spent": [], "waiting": waiting });
        fs::write(folder.join("pairing.json"), kept.to_string()).unwrap();
        let connector = Connector::open(Setup {
            surroundings: Arc::new(Elsewhere(trust)),
            clipboard: Arc::new(Board::default()),
            folder: folder.join(""),
            device_name: "DYTEST".into(),
            now: Now::new(|| NOW),
            pace: HOUR,
        });
        (hub, connector.await)
    });
    let app = mock_app();
    app.manage(OpeningMain::default());
    app.manage(Intake::new(connector, Box::new(|_, _| Ok(()))));
    let window = WebviewWindowBuilder::new(&app, MAIN_LABEL, WebviewUrl::default());
    window.build().unwrap();
    hub.event("request");
    assert!(serve(app.handle(), LaunchRequest::Show));
    assert_eq!(hub.event("request")["path"], "/device/v1/status");
}
