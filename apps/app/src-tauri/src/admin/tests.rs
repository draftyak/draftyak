//! The ways into these forms for native code: `open`, the tray's `pairing_hub::open` and what
//! `install` joins together.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use tauri::{Manager, test::mock_app};

use super::{Reach, install, open, panel::tests::actions};
use crate::{
    approval::{
        operation::{
            Asked, Kind,
            tests::{asked, named},
        },
        panel::Panel,
    },
    clipboard::{Clipboard, tests::Board},
    pairing_hub::{self, PairingHub, tests::Pairing},
};

type Shown = Arc<Mutex<Vec<Box<dyn Panel>>>>;

fn titles(shown: &Shown) -> Vec<&'static str> {
    let shown = shown.lock().unwrap();
    shown.iter().map(|panel| panel.form().title).collect()
}

#[tokio::test]
async fn a_native_caller_opens_the_form_of_a_checked_operation() {
    let (hub, shown) = (Pairing::new().await, Shown::default());
    let (client, window) = (hub.clone(), shown.clone());
    let reach = Reach::new(
        move || Some(Arc::new(client.clone()) as Arc<dyn PairingHub>),
        move |panel| {
            window.lock().unwrap().push(panel);
            Ok(())
        },
    );
    let rights = Kind::DeviceCapabilities;
    for asked in [asked(Kind::DataBackup), asked(rights), named(rights)] {
        open(&reach, asked).await.unwrap();
    }
    let more = "Give a device more rights";
    assert_eq!(titles(&shown), ["Back up this hub", more, more]);
    let first = |at: usize| actions(&shown.lock().unwrap()[at].form())[0];
    assert_eq!(first(1), "confirm");
    assert_eq!(first(2), "continue", "the rights are asked for first");

    hub.hub.state().refused = Some(("new-operation", "FORBIDDEN"));
    let refused = open(&reach, asked(Kind::DataBackup)).await;
    assert_eq!(refused, Err("FORBIDDEN"));
    assert_eq!(titles(&shown).len(), 3, "no form without an operation");
}

#[tokio::test]
async fn the_tray_opens_the_pairing_form_and_hears_why_not() {
    let (app, shown) = (mock_app(), Shown::default());
    assert_eq!(pairing_hub::open(app.handle()), Err("HUB_NOT_READY"));
    app.manage(Arc::new(Board::default()) as Arc<dyn Clipboard>);

    let (window, works) = (shown.clone(), Arc::new(AtomicBool::new(true)));
    let broken = works.clone();
    install(
        app.handle(),
        || None,
        move |_, panel| {
            if !works.load(Ordering::Relaxed) {
                return Err("PANEL_BUSY");
            }
            window.lock().unwrap().push(panel);
            Ok(())
        },
    );
    assert_eq!(pairing_hub::open(app.handle()), Ok(()));
    assert_eq!(titles(&shown), ["Pair a device"]);

    let reach = app.state::<Reach>().inner().clone();
    let backup = Asked::new("data.backup", &[], None).unwrap();
    assert_eq!(open(&reach, backup).await, Err("HUB_NOT_READY"));

    broken.store(false, Ordering::Relaxed);
    assert_eq!(pairing_hub::open(app.handle()), Err("PANEL_BUSY"));
}

#[cfg(feature = "desktop")]
#[test]
fn the_trays_entry_opens_the_pairing_beside_the_event_loop() {
    let (app, (sender, shown)) = (mock_app(), std::sync::mpsc::channel());
    app.manage(Arc::new(Board::default()) as Arc<dyn Clipboard>);
    install(
        app.handle(),
        || None,
        move |_, panel| {
            let own = std::thread::current().name().map(str::to_owned);
            let _ = sender.send((panel.form().title, own));
            Ok(())
        },
    );
    crate::tray::native::open_pairing(app.handle());
    let opened = shown.recv_timeout(std::time::Duration::from_secs(10));
    assert_eq!(opened, Ok(("Pair a device", Some("window".to_owned()))));
}
