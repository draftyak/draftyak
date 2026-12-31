//! Ends a real event loop, because Tauri's mock runtime can't exit. No window opens.

use tauri::{AppHandle, Manager, RunEvent, Wry};

use super::tests::{Scene, accept, ready};
use super::*;
use crate::own_process::in_own_process;
use crate::quit::{native::Screen, site::Site};
use crate::shutdown::{native::on_event, tests::Quiet};
use crate::tray::{
    resident::{Resident, System},
    tests::{blocked, log},
};

fn ended(end: impl Fn(&Resident, &AppHandle<Wry>) + 'static) -> i32 {
    let scene = Scene::new(&["serve"]);
    let host = Arc::new(scene.host(accept()));
    host.start(Mode::Hub).unwrap();
    ready(&host);
    let app = tauri::Builder::<Wry>::default()
        .any_thread()
        .build(tauri::generate_context!())
        .expect("build an app without a window");
    let system = System {
        menu: None,
        screen: Box::new(Screen::new(app.handle().clone(), Arc::new(Site::default()))),
        power: Box::new(Quiet),
        autostart: blocked(),
        log: log().0,
        closing: Box::new(|| {}),
        woken: Box::new(|| {}),
    };
    let resident = Arc::new(Resident::start(host.clone(), system).unwrap());
    app.manage(resident.clone());
    let events: Arc<dyn HubEvents> = resident.clone();
    host.attach(&events);
    let code = app.run_return(move |app, event| {
        if matches!(event, RunEvent::Ready) {
            end(&resident, app);
        }
        on_event(app, &event);
    });
    assert_eq!(host.state().hub, HubPhase::Off);
    for event in ["started", "shutdown", "drained"] {
        assert_eq!(scene.count(event), 1, "{event}");
    }
    code
}

#[test]
#[ignore = "runs the event loop of this desktop"]
fn quit_waits_until_the_hub_has_drained() {
    in_own_process(|| {
        let code = ended(|resident, _| {
            resident.quit.end(DRAIN);
            resident.quit.end(DRAIN);
        });
        assert_eq!(code, 0);
    });
}

#[test]
#[ignore = "runs the event loop of this desktop"]
fn an_exit_that_nobody_asked_for_drains_the_hub_too() {
    in_own_process(|| {
        let code = ended(|_, app| {
            app.exit(3);
            // This one comes while the hub drains and must not cut it short.
            app.exit(4);
        });
        assert_eq!(code, 3);
    });
}

#[test]
#[ignore = "runs the event loop of this desktop"]
fn an_exit_that_comes_during_the_drain_waits_for_it() {
    // The end of a session comes like this and can't be held back.
    in_own_process(|| {
        let code = ended(|resident, app| {
            resident.quit.end(DRAIN);
            app.exit(5);
        });
        assert_eq!(code, 5);
    });
}
