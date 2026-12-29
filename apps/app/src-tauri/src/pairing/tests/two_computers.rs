//! The hub's computer and a second one, each with keys of its own, at the real hub in
//! `hub-runtime/`, where `scripts/stage-hub.ts` puts it for a debug build.

use draftyak_desktop_pairing::Clock;
use draftyak_transport::device_request::DeviceRequest;

use super::*;
use crate::{
    admin::{
        Reach,
        panel::{Timer, tests::press as typed},
    },
    bootstrap::tests::bundled_hub::{Profile, status},
    pairing_hub::{PairingHub, PairingPanel},
    transport_adapter::HubClient,
};

const PIN: &str = "602214";

/// Presses a button of the form that the hub's computer shows.
async fn at_the_hub(panel: &mut dyn Panel, action: &str, pin: Option<&str>) -> Form {
    assert!(matches!(panel.press(typed(action, pin)).await, Next::Again));
    let form = panel.form();
    assert_eq!(form.problem, None);
    form
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn a_second_computer_has_no_rights_until_both_screens_were_compared() {
    let profile = Profile::new();
    let first = profile.launch().await;
    let running = profile.start(&first);
    let hub = running.ready();
    first.ready(hub).await.unwrap();
    status(&first, hub).await;
    let owner = DeviceRequest::new("bootstrap", None, Some(br#"{"pin":"602214"}"#));
    first.client.request(&owner.unwrap()).await.unwrap();

    let second = Computer::new();
    second.clock.store(Now::system().now_ms(), SeqCst);
    let client = first.client.clone();
    let reach = Reach::new(
        move || Some(client.clone() as Arc<dyn PairingHub>),
        |_| Ok(()),
    );
    let clipboard = Arc::new(second.board.clone());
    let mut shows_code = PairingPanel::new(reach, clipboard, Timer::system());
    let code = at_the_hub(&mut shows_code, "open", Some(PIN)).await;
    assert!(shown(&code).contains(&hub_id(&hub.hid)));
    at_the_hub(&mut shows_code, "copy", None).await;

    let app = second.start().await;
    let mut panel = app.connector.panel();
    let consent = press(&mut panel, "paste").await;
    assert_eq!(consent.title, CONSENT);
    assert!(shown(&consent).contains(&hub_id(&hub.hid)));
    press(&mut panel, "connect").await;
    let six = numbers(&until(&mut panel, COMPARE).await);
    let mut compares = eventually(|| match shows_code.refresh() {
        Some(Next::Open(next)) => Some(next),
        _ => None,
    })
    .await;
    assert!(six.is_some());
    assert_eq!(numbers(&compares.form()), six);
    assert_eq!(press(&mut panel, "match").await.title, WAITING);

    let folder = second.folder.join("");
    let waiting = eventually(|| Records::new(&folder).read(NOW).waiting).await;
    at_the_hub(&mut *compares, "match", None).await;
    sleep(Duration::from_millis(100)).await;
    assert_eq!(app.connector.stage(), Stage::Unconfirmed);
    assert_eq!(app.standing(), HubStanding::Unpaired);
    at_the_hub(&mut *compares, "confirm", Some(PIN)).await;
    until(&mut panel, CONNECTED).await;

    let own = HubClient::new(app.host.trust().unwrap());
    let known = own.status().await.unwrap();
    assert_eq!(known.device_id, waiting.pairing.device_id());
    assert!(known.confirmed && known.device_id != first.device().0);
    let rights = status(&first, hub).await.capabilities;
    assert_eq!(known.capabilities, rights, "a desktop's");
    running.quit();
}
