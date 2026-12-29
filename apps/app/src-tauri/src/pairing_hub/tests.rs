//! The hub's side of pairing in memory: one window at a time, three tries, and an end together
//! with the connection that asked for it. A window that ends first says nothing on that connection,
//! as at the real hub. The last tests go over a real pinned connection.

use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use draftyak_protocol::{device_api::check_route_request_bytes, jcs, sign::base64url_encode};
use draftyak_transport::{
    device_events::DeviceEvent,
    device_request::DeviceStatus,
    key_store::testing::TestStore,
    payload::Payload,
    statements::{PreparedStatement, SignedStatement},
};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use zeroize::Zeroizing;

use super::{
    COPY, EventStream, GRACE, OPEN, OpenWindow, PairingHub, PairingPanel, WINDOW, local_only,
};
use crate::{
    admin::{
        Reach,
        panel::{
            AGAIN, CLOSE, PIN as FIELD, Timer,
            tests::{actions, fields, press, timer, words},
        },
    },
    approval::{
        admin_confirm::{
            Answer, Approver, Failure, Names,
            tests::{FakeHub, PIN},
        },
        operation::{
            Kind,
            tests::{ACCOUNT, CANDIDATE, OWNER, subject},
        },
        panel::{Form, Next, Panel},
    },
    clipboard::tests::Board,
    transport_adapter::{
        HubClient,
        tests::{
            DEVICE, PROFILE,
            hub::{Hub, HubKey},
            opened, paired,
        },
    },
};

#[derive(Default)]
pub(crate) struct Side {
    addresses: Vec<String>,
    /// The number of the open window.
    window: Option<u32>,
    /// The ends of the connections that windows were asked for on.
    connections: Vec<watch::Sender<bool>>,
    made: u32,
    tries: u32,
    streams: Vec<mpsc::UnboundedSender<DeviceEvent>>,
    cursors: Vec<Option<String>>,
    events: u32,
}

#[derive(Clone)]
pub(crate) struct Pairing {
    pub(crate) hub: FakeHub,
    side: Arc<Mutex<Side>>,
    board: Board,
}

struct Window {
    number: u32,
    body: Vec<u8>,
    over: watch::Receiver<bool>,
    side: Arc<Mutex<Side>>,
}

struct Stream(mpsc::UnboundedReceiver<DeviceEvent>);

fn locked(side: &Mutex<Side>) -> MutexGuard<'_, Side> {
    side.lock().unwrap_or_else(PoisonError::into_inner)
}

impl OpenWindow for Window {
    fn body(&self) -> &[u8] {
        &self.body
    }

    fn closed(&mut self) -> std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async {
            let _ = self.over.wait_for(|over| *over).await;
        })
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        locked(&self.side)
            .window
            .take_if(|number| *number == self.number);
    }
}

impl EventStream for Stream {
    fn next(&mut self) -> Answer<'_, Option<DeviceEvent>> {
        Box::pin(async { Ok(self.0.recv().await) })
    }
}

/// A pairing code of the hub `pin`, as the hub writes it.
fn code(pin: &str, number: u32, addresses: &[String]) -> String {
    let secret = base64url_encode(&[u8::try_from(number).unwrap(); 16]);
    let payload = json!({
        "hid": pin, "addr": addresses, "pid": secret, "sec": secret,
        "exp": 1_792_343_100_000_u64, "name": "DYK-TEST", "role": "device",
    });
    let bytes = jcs::canonicalize(&payload).unwrap();
    format!("draftyak-pair:v1:{}", base64url_encode(bytes.as_bytes()))
}

impl Pairing {
    pub(crate) async fn new() -> Self {
        let side = Side {
            addresses: vec!["127.0.0.1:7443".into()],
            ..Side::default()
        };
        let hub = FakeHub::new().await;
        hub.state().waiting = Some(Vec::new());
        Self {
            hub,
            side: Arc::new(Mutex::new(side)),
            board: Board::default(),
        }
    }

    fn reach(&self) -> Reach {
        let hub = self.clone();
        Reach::new(
            move || Some(Arc::new(hub.clone()) as Arc<dyn PairingHub>),
            |_| Ok(()),
        )
    }

    fn panel_in(&self, reach: Reach) -> PairingPanel {
        PairingPanel::new(reach, Arc::new(self.board.clone()), timer(&self.hub))
    }

    fn panel(&self) -> PairingPanel {
        self.panel_in(self.reach())
    }

    /// The hub closes every connection too, as it does when it stops.
    fn hang_up(&self) {
        let mut side = locked(&self.side);
        side.window = None;
        for connection in side.connections.drain(..) {
            let _ = connection.send(true);
        }
    }

    /// A device uses the code of the open window, and the hub then has it waiting.
    fn claim(&self, candidate: &str, digits: &str) -> Result<(), &'static str> {
        locked(&self.side)
            .window
            .take()
            .ok_or("PAIR_WINDOW_CLOSED")?;
        self.wait_for(candidate, digits);
        self.announce(&[candidate]);
        Ok(())
    }

    /// A device that pairs again keeps its ID and gets new digits.
    fn wait_for(&self, candidate: &str, digits: &str) {
        let mut device = subject(Kind::PairConfirm);
        device["candidate"] = json!(candidate);
        device["sas"] = json!(digits);
        let mut state = self.hub.state();
        let waiting = state.waiting.as_mut().unwrap();
        waiting.retain(|device| device["candidate"] != candidate);
        waiting.push(device);
    }

    fn failed_claim(&self) {
        let mut side = locked(&self.side);
        side.tries += 1;
        if side.tries == 3 {
            side.window = None;
        }
    }

    /// The hub's news that these devices changed, to every open stream.
    fn announce(&self, ids: &[&str]) {
        let mut side = locked(&self.side);
        side.events += 1;
        let cursor = format!("event-{}", side.events);
        for stream in &side.streams {
            let _ = stream.send(DeviceEvent::Event {
                cursor: cursor.clone(),
                kind: "devices.changed".into(),
                ids: ids.iter().map(|id| (*id).to_owned()).collect(),
            });
        }
    }

    fn window_is_open(&self) -> bool {
        locked(&self.side).window.is_some()
    }
}

impl Approver for Pairing {
    fn names(&self) -> Result<Names, Failure> {
        self.hub.names()
    }
    fn device_status(&self) -> Answer<'_, DeviceStatus> {
        self.hub.device_status()
    }
    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>> {
        self.hub.ask(route, id, body)
    }
    fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, Failure> {
        self.hub.sign(statement)
    }
}

impl PairingHub for Pairing {
    fn open_window<'a>(&'a self, body: &'a [u8]) -> Answer<'a, Box<dyn OpenWindow>> {
        Box::pin(async move {
            assert!(check_route_request_bytes("pairing-window", Some(body)));
            let request = jcs::parse_strict(body).unwrap();
            self.hub
                .may("approve")
                .and_then(|()| self.hub.check_pin(&request["pin"]))
                .map_err(Failure::refused)?;
            let pin = self.names()?.hub;
            let (over, ended) = watch::channel(false);
            let mut side = locked(&self.side);
            side.made += 1;
            side.tries = 0;
            let number = side.made;
            let pairing_code = code(&pin, number, &side.addresses);
            side.window = Some(number);
            side.connections.push(over);
            drop(side);
            Ok(Box::new(Window {
                number,
                body: json!({"pairingCode": pairing_code})
                    .to_string()
                    .into_bytes(),
                over: ended,
                side: self.side.clone(),
            }) as Box<dyn OpenWindow>)
        })
    }

    fn listen(&self, after: Option<String>) -> Answer<'_, Box<dyn EventStream>> {
        let (send, receive) = mpsc::unbounded_channel();
        let _ = send.send(DeviceEvent::Ready {
            cursor: "start".into(),
        });
        let mut side = locked(&self.side);
        side.streams.push(send);
        side.cursors.push(after);
        Box::pin(async { Ok(Box::new(Stream(receive)) as Box<dyn EventStream>) })
    }
}

/// Lets the panel's own tasks run until they wait again.
async fn settle() {
    for _ in 0..200 {
        tokio::task::yield_now().await;
    }
}

async fn pressed(panel: &mut PairingPanel, action: &str, pin: Option<&str>) -> Form {
    assert!(matches!(panel.press(press(action, pin)).await, Next::Again));
    settle().await;
    panel.form()
}

async fn shown() -> (Pairing, PairingPanel) {
    let hub = Pairing::new().await;
    let mut panel = hub.panel();
    pressed(&mut panel, OPEN, Some(PIN)).await;
    assert!(hub.window_is_open());
    (hub, panel)
}

/// The panel that a found device opens.
fn found(panel: &mut PairingPanel) -> Box<dyn Panel> {
    match panel.refresh() {
        Some(Next::Open(next)) => next,
        _ => panic!("no device was found"),
    }
}

#[tokio::test]
async fn the_pin_comes_first_and_the_code_ends_with_the_form() {
    let hub = Pairing::new().await;
    let mut panel = hub.panel();
    let first = panel.form();
    assert_eq!(actions(&first), [OPEN, CLOSE]);
    assert_eq!(fields(&first), [FIELD]);
    assert!(!first.waiting && panel.refresh().is_none());

    for (pin, problem) in [
        (None, "A PIN has 6 to 64 digits."),
        (Some("000000"), "That PIN isn't right."),
    ] {
        let form = pressed(&mut panel, OPEN, pin).await;
        assert_eq!(form.problem.as_deref(), Some(problem));
        assert!(!hub.window_is_open() && !words(&form).contains("draftyak-pair"));
    }

    let form = pressed(&mut panel, OPEN, Some(PIN)).await;
    let expected = code(&hub.names().unwrap().hub, 1, &["127.0.0.1:7443".into()]);
    let hub_id = Payload::decode(&expected, 0).unwrap().preview().hub_id;
    assert!(words(&form).contains(&format!(r#""Hub ID","value":["{hub_id}"]"#)));
    assert!(words(&form).contains(&expected));
    assert!(words(&form).contains("The code ends at 13:05:00, or after three wrong tries."));
    assert_eq!(actions(&form), [COPY, AGAIN, CLOSE]);
    assert!(form.waiting && fields(&form).is_empty() && hub.window_is_open());

    assert!(matches!(panel.press(press(CLOSE, None)).await, Next::Close));
    settle().await;
    assert!(!hub.window_is_open());
    assert!(!words(&panel.form()).contains("draftyak-pair"));
}

#[tokio::test]
async fn native_code_copies_the_code_while_it_lasts_and_says_when_it_could_not() {
    let (hub, mut panel) = shown().await;
    let expected = code(&hub.names().unwrap().hub, 1, &["127.0.0.1:7443".into()]);
    hub.board.hold(None);
    let form = pressed(&mut panel, COPY, None).await;
    assert_eq!(
        form.problem.as_deref(),
        Some("The code couldn't be copied. Try again.")
    );
    assert!(!words(&form).contains("The code was copied"));

    hub.board.hold(Some("something else"));
    let form = pressed(&mut panel, COPY, None).await;
    assert_eq!(form.problem, None);
    assert!(words(&form).contains("The code was copied"));
    assert_eq!(hub.board.held(), Some(expected));

    hub.board.hold(Some("something else"));
    hub.hang_up();
    settle().await;
    let form = pressed(&mut panel, COPY, None).await;
    assert_eq!(actions(&form), [AGAIN, CLOSE]);
    assert_eq!(hub.board.held().as_deref(), Some("something else"));
}

#[tokio::test]
async fn too_many_wrong_pins_lock_the_pin() {
    let hub = Pairing::new().await;
    let mut panel = hub.panel();
    for _ in 0..5 {
        pressed(&mut panel, OPEN, Some("000000")).await;
    }
    let form = pressed(&mut panel, OPEN, Some(PIN)).await;
    assert!(form.problem.unwrap().contains("locked"));
    assert!(!hub.window_is_open());
}

#[tokio::test]
async fn a_claim_after_the_form_is_gone_finds_no_window() {
    for how in ["cancel", "closed", "dropped"] {
        let (hub, mut panel) = shown().await;
        match how {
            "cancel" => assert!(matches!(panel.press(press(CLOSE, None)).await, Next::Close)),
            "closed" => panel.closed(),
            _ => drop(panel),
        }
        settle().await;
        assert_eq!(
            hub.claim(CANDIDATE, "004917"),
            Err("PAIR_WINDOW_CLOSED"),
            "{how}"
        );
        assert!(hub.hub.state().routes.is_empty(), "{how}");
    }
}

#[tokio::test]
async fn a_code_that_failed_three_times_can_be_replaced_from_its_own_form() {
    let (hub, mut panel) = shown().await;
    let first = words(&panel.form());
    for _ in 0..3 {
        hub.failed_claim();
    }
    settle().await;
    assert_eq!(hub.claim(CANDIDATE, "004917"), Err("PAIR_WINDOW_CLOSED"));
    assert!(panel.refresh().is_none(), "the hub doesn't tell");
    let form = panel.form();
    assert!(words(&form).contains("Make a new one if the other device doesn't take it"));
    assert_eq!(actions(&form), [COPY, AGAIN, CLOSE]);

    let again = pressed(&mut panel, AGAIN, None).await;
    assert_eq!(fields(&again), [FIELD], "every code needs the PIN");
    assert!(!words(&again).contains("draftyak-pair"), "a dead code");
    let second = pressed(&mut panel, OPEN, Some(PIN)).await;
    assert!(words(&second).contains("draftyak-pair") && words(&second) != first);
    hub.claim(CANDIDATE, "004917").unwrap();
    settle().await;
    found(&mut panel);
}

#[tokio::test]
async fn a_new_code_ends_the_one_before_it() {
    let (hub, mut panel) = shown().await;
    pressed(&mut panel, AGAIN, None).await;
    assert!(!hub.window_is_open());
    assert_eq!(hub.claim(CANDIDATE, "004917"), Err("PAIR_WINDOW_CLOSED"));
}

#[tokio::test]
async fn a_hub_that_hangs_up_ends_the_code() {
    let (hub, mut panel) = shown().await;
    hub.hang_up();
    settle().await;
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    let form = panel.form();
    assert!(!words(&form).contains("draftyak-pair"), "a dead code");
    assert_eq!(actions(&form), [AGAIN, CLOSE]);
    assert!(form.waiting && panel.refresh().is_none(), "news may follow");
    hub.hub.pass(GRACE);
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    let over = panel.form();
    assert!(words(&over).contains("The code has ended."));
    assert_eq!(actions(&over), [AGAIN, CLOSE]);
}

#[tokio::test]
async fn a_code_lasts_five_minutes_at_most() {
    let (hub, mut panel) = shown().await;
    hub.hub.pass(Duration::from_secs(299));
    assert!(panel.refresh().is_none());
    assert!(words(&panel.form()).contains("The code ends at 13:05:00,"));
    hub.hub.pass(Duration::from_secs(1));
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    settle().await;
    assert!(!hub.window_is_open());
    assert!(!words(&panel.form()).contains("draftyak-pair"));
    hub.hub.pass(GRACE);
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    assert_eq!(actions(&panel.form()), [AGAIN, CLOSE]);
}

#[tokio::test]
async fn a_device_that_came_just_in_time_is_still_found() {
    let (hub, mut panel) = shown().await;
    hub.hub.pass(Duration::from_secs(299));
    hub.claim(CANDIDATE, "004917").unwrap();
    hub.hub.pass(Duration::from_secs(2));
    settle().await;
    found(&mut panel);
}

#[tokio::test]
async fn a_second_window_lives_on_when_the_first_form_closes() {
    let (hub, mut first) = shown().await;
    let mut second = hub.panel();
    pressed(&mut second, OPEN, Some(PIN)).await;
    assert!(hub.window_is_open());
    assert!(first.refresh().is_none() && second.refresh().is_none());
    assert_eq!(actions(&first.form()), [COPY, AGAIN, CLOSE]);
    assert!(words(&second.form()).contains("draftyak-pair"));
    drop(first);
    settle().await;
    assert!(
        hub.window_is_open(),
        "the first one's end is not the second's"
    );
}

#[tokio::test]
async fn a_waiting_device_is_compared_and_confirmed() {
    let (hub, mut panel) = shown().await;
    hub.announce(&[DEVICE, ACCOUNT]);
    settle().await;
    assert!(panel.refresh().is_none(), "other devices are passed over");
    hub.claim(CANDIDATE, "004917").unwrap();
    settle().await;
    let mut confirmation = found(&mut panel);
    assert!(panel.refresh().is_none());
    let form = confirmation.form();
    assert_eq!(form.title, "Confirm a new device");
    assert!(words(&form).contains(r#""groups":["004","917"]"#));
    assert!(fields(&form).is_empty(), "no PIN before the comparison");

    confirmation.press(press("match", None)).await;
    confirmation.press(press("confirm", Some(PIN))).await;
    let state = hub.hub.state();
    assert_eq!(state.effects.len(), 1);
    assert_eq!(state.effects[0]["candidate"], CANDIDATE);
}

#[tokio::test]
async fn a_second_waiting_device_never_takes_the_place_of_the_first() {
    let (hub, mut panel) = shown().await;
    hub.claim(CANDIDATE, "004917").unwrap();
    hub.wait_for(OWNER, "998877");
    hub.announce(&[OWNER]);
    settle().await;
    let mut confirmation = found(&mut panel);
    hub.announce(&[OWNER]);
    settle().await;
    assert!(panel.refresh().is_none());
    confirmation.refresh();
    let form = words(&confirmation.form());
    assert!(form.contains(r#""groups":["004","917"]"#) && !form.contains("998"));
    let created = hub.hub.state().made;
    assert_eq!(created, 1, "nothing is asked about the second one");
}

#[tokio::test]
async fn a_device_with_other_digits_is_only_shown_again_with_new_ones() {
    let hub = Pairing::new().await;
    let reach = hub.reach();
    let open = async || {
        let mut panel = hub.panel_in(reach.clone());
        pressed(&mut panel, OPEN, Some(PIN)).await;
        panel
    };
    let mut panel = open().await;
    hub.claim(CANDIDATE, "004917").unwrap();
    settle().await;
    found(&mut panel).press(press("differ", None)).await;

    let mut panel = open().await;
    hub.announce(&[CANDIDATE]);
    settle().await;
    assert!(panel.refresh().is_none(), "the same digits again");
    hub.claim(CANDIDATE, "550011").unwrap();
    settle().await;
    let form = words(&found(&mut panel).form());
    assert!(form.contains(r#""groups":["550","011"]"#));
}

#[tokio::test]
async fn a_named_device_is_asked_about_until_the_hub_answers() {
    let (hub, mut panel) = shown().await;
    hub.hub.state().refused = Some(("new-operation", "UNAVAILABLE"));
    hub.claim(CANDIDATE, "004917").unwrap();
    let asked = || {
        let state = hub.hub.state();
        let asked = state
            .routes
            .iter()
            .filter(|route| **route == "new-operation");
        asked.count()
    };
    for _ in 0..200 {
        if asked() > 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(asked() > 3);
    hub.hub.pass(WINDOW + GRACE);
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    assert!(words(&panel.form()).contains("Looking for the device."));
    assert!(panel.refresh().is_none(), "the hub still owes an answer");

    hub.hub.state().refused = None;
    let mut next = None;
    for _ in 0..200 {
        next = panel.refresh();
        if next.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(matches!(next, Some(Next::Open(_))));
}

#[tokio::test]
async fn a_restart_or_a_revoked_approver_leaves_the_device_without_rights() {
    for what in ["restart", "revoked"] {
        let (hub, mut panel) = shown().await;
        hub.claim(CANDIDATE, "004917").unwrap();
        settle().await;
        let mut confirmation = found(&mut panel);
        confirmation.press(press("match", None)).await;
        if what == "restart" {
            hub.hub.restart();
        } else {
            hub.hub.state().capabilities.clear();
        }
        confirmation.press(press("confirm", Some(PIN))).await;
        assert_eq!(actions(&confirmation.form()), [AGAIN, CLOSE], "{what}");
        assert_eq!(hub.hub.state().effects.len(), 0, "{what}");
    }
}

#[tokio::test]
async fn a_broken_stream_goes_on_after_the_last_event() {
    let (hub, mut panel) = shown().await;
    hub.announce(&[DEVICE]);
    settle().await;
    locked(&hub.side).streams.clear();
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if !locked(&hub.side).streams.is_empty() {
            break;
        }
    }
    assert_eq!(
        locked(&hub.side).cursors,
        [None, Some("event-1".to_owned())]
    );
    hub.claim(CANDIDATE, "004917").unwrap();
    settle().await;
    found(&mut panel);
}

#[tokio::test]
async fn the_form_says_which_devices_the_code_can_reach() {
    let hub = Pairing::new().await;
    let only_here = "This code only works on this computer.";
    for (addresses, works_elsewhere) in [
        (vec!["127.0.0.1:7443", "[::1]:7443"], false),
        (vec!["127.0.0.1:7443", "192.0.2.10:7443"], true),
        (vec!["hub.example.test:7443"], true),
    ] {
        locked(&hub.side).addresses = addresses.iter().map(|at| (*at).to_owned()).collect();
        let mut panel = hub.panel();
        let form = pressed(&mut panel, OPEN, Some(PIN)).await;
        for address in addresses {
            assert!(words(&form).contains(&format!("[\"{address}\"]")));
        }
        assert_eq!(words(&form).contains(only_here), !works_elsewhere);
    }
    for (address, local) in [
        ("127.0.0.1:1", true),
        ("127.9.9.9:1", true),
        ("[::1]:1", true),
        ("localhost:1", true),
        ("hub.localhost:1", true),
        ("192.0.2.10:1", false),
        ("[2001:db8::1]:1", false),
        ("localhost.example.test:1", false),
    ] {
        assert_eq!(local_only(address), local, "{address}");
    }
}

#[tokio::test]
async fn a_code_of_another_hub_is_never_shown_and_no_hub_is_said() {
    let hub = Pairing::new().await;
    let names = hub.names().unwrap();
    let other = json!({"pairingCode": code(&"f".repeat(64), 1, &["127.0.0.1:1".into()])});
    assert_eq!(
        super::read_code(other.to_string().as_bytes(), &names.hub),
        Err(Failure::refused("PAIR_CODE_OTHER_HUB"))
    );
    let reach = Reach::new(|| None, |_| Ok(()));
    let mut panel = PairingPanel::new(reach, Arc::new(Board::default()), timer(&hub.hub));
    let form = pressed(&mut panel, OPEN, Some(PIN)).await;
    assert_eq!(form.problem.as_deref(), Some("The hub didn't answer."));
}

/// A panel for the synthetic hub, over a real pinned connection.
fn over(client: &HubClient) -> PairingPanel {
    let client = client.clone();
    let reach = Reach::new(
        move || Some(Arc::new(client.clone()) as Arc<dyn PairingHub>),
        |_| Ok(()),
    );
    PairingPanel::new(reach, Arc::new(Board::default()), Timer::system())
}

fn text(value: Value) -> Value {
    json!({"text": value.to_string()})
}

async fn connected(more: Vec<Value>, event: bool) -> (Hub, HubClient) {
    let (records, key) = (TestStore::new(), HubKey::new());
    let pin: String = key.pin().iter().map(|byte| format!("{byte:02x}")).collect();
    let mut frames = vec![json!({"cursor": "one", "type": "ready"}).to_string()];
    if event {
        let changed = json!({"cursor": "two", "type": "event", "kind": "devices.changed",
            "ids": [CANDIDATE]});
        frames.push(changed.to_string());
    }
    let window = json!({"pairingCode": code(&pin, 1, &["127.0.0.1:7443".into()])});
    let mut script = vec![
        json!({"frames": frames}),
        json!({"keep": true, "text": window.to_string()}),
    ];
    script.extend(more);
    let (hub, _) = paired(&records, PROFILE, &key, json!(script)).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    (hub, client)
}

async fn closes(hub: Hub) -> Hub {
    tokio::task::spawn_blocking(move || {
        hub.event("closed");
        hub
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn cancel_and_forget_end_the_real_connection_of_the_window() {
    let (hub, client) = connected(Vec::new(), false).await;
    let mut panel = over(&client);
    let form = pressed(&mut panel, OPEN, Some(PIN)).await;
    assert!(words(&form).contains("draftyak-pair"), "{form:?}");
    let stream = hub.event("stream");
    assert_eq!(stream["request"], r#"{"after":null}"#);
    let asked = hub.event("request");
    assert_eq!(asked["path"], "/device/v1/pairing/windows");
    assert_eq!(
        asked["body"],
        format!(r#"{{"pin":"{PIN}","role":"device"}}"#)
    );
    panel.closed();
    let seen = closes(hub).await.stop();
    assert_eq!((seen.requests, seen.unexpected), (2, 0));

    let (hub, client) = connected(Vec::new(), false).await;
    let mut panel = over(&client);
    pressed(&mut panel, OPEN, Some(PIN)).await;
    client.trust().forget().await.unwrap();
    settle().await;
    assert!(!words(&panel.form()).contains("draftyak-pair"));
    closes(hub).await;
}

#[tokio::test]
async fn a_device_is_found_over_the_real_event_stream() {
    const OPERATION: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
    let device = subject(Kind::PairConfirm);
    let digest = draftyak_protocol::hash::jcs_sha256(&device).unwrap();
    let (hub, client) = connected(
        vec![
            text(json!({
                "deviceId": DEVICE, "epoch": 3, "confirmed": true, "testUpstreams": false,
                "capabilities": ["read", "draft", "organize", "approve", "admin"],
            })),
            text(json!({"id": OPERATION})),
            text(json!({
                "id": OPERATION, "kind": "pair-confirm", "digest": digest, "subject": device,
                "expiresAt": 1_792_342_920_000_u64, "remainingMs": 120_000,
            })),
        ],
        true,
    )
    .await;
    let mut panel = over(&client);
    pressed(&mut panel, OPEN, Some(PIN)).await;
    let mut next = None;
    for _ in 0..400 {
        next = panel.refresh();
        if next.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let Some(Next::Open(confirmation)) = next else {
        panic!("no device was found");
    };
    assert!(words(&confirmation.form()).contains(r#""groups":["004","917"]"#));
    let seen = hub.stop();
    assert_eq!((seen.requests, seen.unexpected), (5, 0));
}
