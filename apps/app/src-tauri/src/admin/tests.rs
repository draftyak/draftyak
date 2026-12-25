//! The ways into these forms for native code: `open`, the tray's `pairing_hub::open` and what
//! `install` joins together.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use tauri::{Manager, test::mock_app};

use super::{Reach, install, open};
use crate::{
    approval::{
        operation::{Asked, Kind, tests::asked},
        panel::Panel,
    },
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
    for kind in [Kind::DataBackup, Kind::AccountConnect] {
        open(&reach, asked(kind)).await.unwrap();
    }
    assert_eq!(titles(&shown), ["Back up this hub", "Connect an account"]);

    hub.hub.state().refused = Some(("new-operation", "FORBIDDEN"));
    let refused = open(&reach, asked(Kind::DataBackup)).await;
    assert_eq!(refused, Err("FORBIDDEN"));
    assert_eq!(titles(&shown).len(), 2, "no form without an operation");
}

#[tokio::test]
async fn the_tray_opens_the_pairing_form_and_hears_why_not() {
    let (app, shown) = (mock_app(), Shown::default());
    assert_eq!(pairing_hub::open(app.handle()), Err("HUB_NOT_READY"));

    let (window, works) = (shown.clone(), Arc::new(AtomicBool::new(true)));
    let broken = works.clone();
    install(
        app.handle(),
        || None,
        move |_, panel| {
            if !works.load(Ordering::Relaxed) {
                return Err(tauri::Error::WindowNotFound);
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
    let refused = pairing_hub::open(app.handle());
    assert_eq!(refused, Err("APPROVAL_WINDOW_UNAVAILABLE"));
}
