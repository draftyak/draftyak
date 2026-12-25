//! Synthetic hubs and stores only; every connection is a real pinned one on this machine.

use std::{
    collections::VecDeque,
    fs,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::{Duration, Instant},
};

use draftyak_transport::{
    device_request::DeviceRequest,
    key_store::{HubPairing, StoreError, testing::TestStore},
};
use serde_json::{Value, json};
use tokio::time::{sleep, timeout};

use super::{Host, open};
use crate::{
    approval::panel::{Next, Panel, Press},
    autostart::tests::Folder,
    device_store::DeviceStore,
    transport_adapter::{
        HubClient, HubError,
        tests::{
            DEVICE, PROFILE,
            hub::{Hub, HubKey},
            opened, paired,
        },
    },
    trust::{HubStanding, HubTrust, TrustError},
};

type Shown = Box<dyn Panel>;
type Fault = fn(&TestStore, bool) -> Result<(), StoreError>;

/// What outlives the app: its record in the credential store and its folder.
struct Profile {
    records: TestStore,
    folders: Folder,
}

impl Profile {
    fn new() -> Self {
        let folders = Folder::new();
        fs::create_dir(folders.join("own")).unwrap();
        Self {
            records: TestStore::new(),
            folders,
        }
    }

    async fn paired(script: Value) -> (Self, Hub) {
        let profile = Self::new();
        let (hub, _) = paired(&profile.records, PROFILE, &HubKey::new(), script).await;
        (profile, hub)
    }

    /// Paired with a hub whose address isn't known now.
    async fn alone() -> Self {
        let profile = Self::new();
        pair(&profile.start().await.trust(), &HubKey::new()).await;
        profile
    }

    fn folder(&self) -> PathBuf {
        self.folders.join("own")
    }

    /// The next start of the app.
    async fn start(&self) -> Arc<App> {
        let store = DeviceStore::from(self.records.open(PROFILE).unwrap());
        let trust = HubTrust::open(store.marking_in(&self.folder())).await;
        Arc::new(App {
            client: Mutex::new(Some(Arc::new(HubClient::new(trust)))),
            ..App::default()
        })
    }

    fn has_keys(&self) -> bool {
        self.records.record(PROFILE).unwrap().is_some()
    }
}

#[derive(Default)]
struct App {
    client: Mutex<Option<Arc<HubClient>>>,
    refusal: Mutex<Option<StoreError>>,
    own: AtomicBool,
    retries: AtomicU32,
    left: AtomicU32,
    /// What deleting the choice and leaving answer before they work.
    kept: Mutex<VecDeque<&'static str>>,
    failures: Mutex<VecDeque<&'static str>>,
}

impl App {
    fn trust(&self) -> HubTrust {
        self.client().unwrap().trust().clone()
    }

    fn left(&self) -> u32 {
        self.left.load(Ordering::SeqCst)
    }

    fn show(self: &Arc<Self>) -> Result<Shown, &'static str> {
        let host: Arc<dyn Host> = self.clone();
        let mut shown = None;
        open(&host, |panel| {
            shown = Some(panel);
            Ok(())
        })?;
        Ok(shown.unwrap())
    }
}

impl Host for App {
    fn client(&self) -> Option<Arc<HubClient>> {
        self.client.lock().unwrap().clone()
    }

    fn refusal(&self) -> Option<StoreError> {
        *self.refusal.lock().unwrap()
    }

    fn runs_the_hub(&self) -> bool {
        self.own.load(Ordering::SeqCst)
    }

    fn retry(&self) -> Result<(), &'static str> {
        self.retries.fetch_add(1, Ordering::SeqCst);
        let client = self.client().ok_or("HUB_NOT_STARTED")?;
        tokio::spawn(async move { client.trust().reload().await });
        Ok(())
    }

    fn forget_choice(&self) -> Result<(), &'static str> {
        assert_eq!(self.left(), 0, "the first choice was already on show");
        self.kept.lock().unwrap().pop_front().map_or(Ok(()), Err)
    }

    fn leave(&self) -> Result<(), &'static str> {
        self.left.fetch_add(1, Ordering::SeqCst);
        self.failures
            .lock()
            .unwrap()
            .pop_front()
            .map_or(Ok(()), Err)
    }
}

async fn pair(trust: &HubTrust, key: &HubKey) {
    let attempted = trust.begin_pairing(key.pin()).await.unwrap();
    let pairing = HubPairing::new(DEVICE, 3, &[]).unwrap();
    trust.complete_pairing(attempted, pairing).await.unwrap();
}

fn status(epoch: u64) -> Value {
    let body = format!(
        r#"{{"capabilities":["read","approve"],"confirmed":true,"deviceId":"{DEVICE}","epoch":{epoch},"testUpstreams":false}}"#
    );
    json!({ "text": body })
}

fn press(action: &str) -> Press {
    Press {
        action: action.into(),
        ..Press::default()
    }
}

fn ticked(on: bool) -> Press {
    Press {
        checks: [("way-back".to_owned(), on)].into(),
        ..press("forget")
    }
}

fn form(panel: &Shown) -> Value {
    serde_json::to_value(panel.form()).unwrap()
}

/// All that the owner can press, with its style.
fn buttons(form: &Value) -> Vec<(&str, &str, &str)> {
    form["buttons"]
        .as_array()
        .unwrap()
        .iter()
        .map(|button| {
            assert_eq!(button["enabled"], true);
            let text = |name: &str| button[name].as_str().unwrap();
            (text("action"), text("label"), text("style"))
        })
        .collect()
}

const DECISION: [(&str, &str, &str); 2] = [
    ("cancel", "Keep", "plain"),
    ("forget", "Forget hub", "danger"),
];
const ONLY_AGAIN: [(&str, &str, &str); 1] = [("retry", "Try again", "main")];

fn has(form: &Value, text: &str) -> bool {
    form.to_string().contains(text)
}

/// Waits until the hub's word is in the form.
async fn heard(panel: &mut Shown) -> Value {
    timeout(Duration::from_secs(10), async {
        while !matches!(panel.refresh(), Some(Next::Again)) {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the hub was not asked");
    form(panel)
}

#[tokio::test]
async fn the_owner_sees_what_forgetting_does_and_keeping_does_nothing() {
    let (profile, hub) = Profile::paired(json!([status(3)])).await;
    let app = profile.start().await;
    let HubStanding::Paired(fingerprint) = app.trust().standing() else {
        panic!("no paired hub");
    };
    let kept = profile.records.record(PROFILE).unwrap().unwrap();
    let mut panel = app.show().unwrap();
    let mut expected = json!({
        "title": "Forget this hub?",
        "blocks": [
            { "kind": "facts", "facts": [{ "label": "Hub", "value": [fingerprint] }] },
            { "kind": "notice", "tone": "info", "text": "Asking the hub about this computer." },
            { "kind": "text", "text": "This computer deletes its keys for that hub. To read or approve there again, it has to be paired and confirmed again." },
            { "kind": "text", "text": "The hub keeps its mail and its scheduled messages." },
            { "kind": "text", "text": "This computer stays in the hub's list of devices until it is revoked there." },
        ],
        "buttons": [
            { "action": "cancel", "label": "Keep", "style": "plain", "enabled": true },
            { "action": "forget", "label": "Forget hub", "style": "danger", "enabled": true },
        ],
        "waiting": true,
    });
    assert_eq!(form(&panel), expected);
    let after = heard(&mut panel).await;
    expected["blocks"][1]["text"] = "The hub can be reached. Revoke this computer there first: forgetting it here doesn't take it off the hub's list of devices.".into();
    expected["waiting"] = false.into();
    assert_eq!(after, expected);
    assert!(panel.refresh().is_none());

    for foreign in ["", "FORGET", "retry", "yes"] {
        assert!(matches!(panel.press(press(foreign)).await, Next::Again));
    }
    assert!(matches!(panel.press(press("cancel")).await, Next::Close));
    panel.closed();
    assert!(profile.records.record(PROFILE).unwrap().unwrap() == kept);
    assert!(app.trust().admit().is_ok());
    assert_eq!((app.left(), hub.stop().accepted), (0, 1));
}

#[tokio::test]
async fn forgetting_ends_a_running_request_and_returns_to_the_first_choice() {
    let (profile, hub) = Profile::paired(json!([status(3), { "silent": true }])).await;
    let app = profile.start().await;
    let mut panel = app.show().unwrap();
    heard(&mut panel).await;
    hub.event("request");
    let client = app.client().unwrap();
    let running = tokio::spawn({
        let client = client.clone();
        async move {
            let request = DeviceRequest::new("sync-pause", None, Some(br#"{"paused":true}"#));
            client.request(&request.unwrap()).await.map(drop)
        }
    });
    let hub = tokio::task::spawn_blocking(move || {
        hub.event("request");
        hub
    });
    let hub = hub.await.unwrap();
    let started = Instant::now();
    assert!(matches!(panel.press(press("forget")).await, Next::Close));
    assert!(started.elapsed() < Duration::from_secs(4));
    assert_eq!(
        running.await.unwrap(),
        Err(HubError::Trust(TrustError::Changed))
    );
    assert!(!profile.has_keys());
    assert_eq!(client.trust().standing(), HubStanding::Unpaired);
    assert_eq!(app.left(), 1);
    assert_eq!(app.show().err(), Some("HUB_NOT_PAIRED"));
    assert_eq!(profile.start().await.show().err(), Some("HUB_NOT_PAIRED"));
    drop(hub);
}

#[tokio::test]
async fn the_hubs_own_computer_warns_first_and_asks_for_a_way_back() {
    let (profile, hub) = Profile::paired(json!([status(3), status(3)])).await;
    let app = profile.start().await;
    app.own.store(true, Ordering::SeqCst);
    let mut panel = app.show().unwrap();
    let first = heard(&mut panel).await;
    let warning = [("cancel", "Keep", "plain"), ("go-on", "Go on", "danger")];
    assert_eq!(buttons(&first), warning);
    assert!(has(&first, "the hub's own key stay, but the hub stops."));
    assert!(!has(&first, "Revoke this computer there first"));
    // The first form has no button for it, and native code doesn't take it either.
    assert!(matches!(panel.press(ticked(true)).await, Next::Again));
    assert_eq!(buttons(&form(&panel)), warning);

    assert!(matches!(panel.press(press("go-on")).await, Next::Again));
    let second = form(&panel);
    assert_eq!(second["title"], "Forget the hub on its own computer?");
    assert_eq!(second["blocks"][0]["tone"], "danger");
    assert_eq!(
        second["blocks"][2],
        json!({
            "kind": "check",
            "name": "way-back",
            "label": "I have another approving device or the recovery code.",
            "required": true,
            "on": false,
        })
    );
    assert_eq!(buttons(&second), DECISION);
    for unticked in [press("forget"), ticked(false)] {
        assert!(matches!(panel.press(unticked).await, Next::Again));
        assert!(has(&form(&panel), "First say that you have another"));
    }
    assert!(profile.has_keys() && app.left() == 0);
    assert!(matches!(panel.press(press("cancel")).await, Next::Close));
    assert!(profile.has_keys());

    let mut panel = app.show().unwrap();
    assert!(matches!(panel.press(press("go-on")).await, Next::Again));
    assert!(matches!(panel.press(ticked(true)).await, Next::Close));
    assert!(!profile.has_keys() && app.left() == 1);
    drop(hub);
}

#[tokio::test]
async fn the_form_says_what_is_wrong_with_the_hub_and_what_helps() {
    let refused = json!({ "status": 403, "text": r#"{"code":"FORBIDDEN"}"# });
    for (script, tone, text) in [
        (refused, "warning", "doesn't let this computer in any more"),
        (status(2), "warning", "went back to an earlier state"),
        (
            json!({ "status": 503, "text": r#"{"code":"UNAVAILABLE"}"# }),
            "info",
            "can't be reached now. Revoke this computer there later",
        ),
        (json!({ "drop": true }), "info", "can't be reached now"),
    ] {
        let (profile, hub) = Profile::paired(json!([script])).await;
        let app = profile.start().await;
        let mut panel = app.show().unwrap();
        let form = heard(&mut panel).await;
        assert_eq!(form["blocks"][1]["tone"], tone);
        assert!(form["blocks"][1]["text"].as_str().unwrap().contains(text));
        assert_eq!(buttons(&form), DECISION);
        assert!(matches!(panel.press(press("forget")).await, Next::Close));
        assert!(!profile.has_keys() && app.left() == 1);
        drop(hub);
    }
}

#[tokio::test]
async fn another_key_at_the_hubs_address_is_never_trusted() {
    let profile = Profile::new();
    let key = HubKey::new();
    let (hub, certificate) = paired(&profile.records, PROFILE, &key, json!([])).await;
    let stranger = HubKey::new().serve(certificate, json!([]));
    let app = profile.start().await;
    app.client()
        .unwrap()
        .set_local_address(Some(stranger.address.parse().unwrap()))
        .unwrap();
    for own in [false, true] {
        app.own.store(own, Ordering::SeqCst);
        let mut panel = app.show().unwrap();
        let form = heard(&mut panel).await;
        assert_eq!(form["blocks"][1]["tone"], "danger");
        assert!(has(&form, "answers with another key, and no signed notice"));
        assert!(has(&form, "only if you know that the hub was set up anew"));
        assert!(matches!(panel.press(press("cancel")).await, Next::Close));
    }
    assert!(profile.has_keys());
    assert_eq!(stranger.stop().requests + hub.stop().requests, 0);
}

#[tokio::test]
async fn a_failed_step_leaves_only_trying_again_also_after_a_restart() {
    let profile = Profile::alone().await;
    let faults: [(Fault, &str); 3] = [
        (TestStore::fail_writes, "STORE_WRITE_FAILED"),
        (TestStore::ignore_removes, "STORE_WRITE_FAILED"),
        (TestStore::fail_reads, "STORE_UNAVAILABLE"),
    ];
    let mut action = "forget";
    for (fail, code) in faults {
        let app = profile.start().await;
        let mut panel = app.show().unwrap();
        fail(&profile.records, true).unwrap();
        for _ in 0..2 {
            assert!(matches!(panel.press(press(action)).await, Next::Again));
            action = "retry";
            let failed = form(&panel);
            assert_eq!(failed["title"], "Forgetting isn't finished");
            assert_eq!(failed["blocks"][1]["facts"][0]["value"], json!([code]));
            assert_eq!(buttons(&failed), ONLY_AGAIN);
            assert_eq!(failed["waiting"], false);
        }
        for other in ["cancel", "forget", "go-on"] {
            assert!(matches!(panel.press(press(other)).await, Next::Again));
        }
        assert_eq!(app.trust().admit().err(), Some(TrustError::Forgetting));
        assert_eq!(app.left(), 0);
        fail(&profile.records, false).unwrap();

        let panel = profile.start().await.show().unwrap();
        let restarted = form(&panel);
        assert_eq!(restarted["title"], "Forgetting isn't finished");
        assert!(has(&restarted, "HUB_FORGET_UNFINISHED"));
        assert_eq!(buttons(&restarted), ONLY_AGAIN);
    }
    let app = profile.start().await;
    let mut panel = app.show().unwrap();
    assert!(matches!(panel.press(press("retry")).await, Next::Close));
    assert!(!profile.has_keys() && app.left() == 1);
    assert_eq!(profile.start().await.show().err(), Some("HUB_NOT_PAIRED"));
}

#[tokio::test]
async fn a_choice_that_stays_stored_keeps_the_profile_locked() {
    let profile = Profile::alone().await;
    let app = profile.start().await;
    app.kept.lock().unwrap().push_back("HUB_MODE_UNAVAILABLE");
    let mut panel = app.show().unwrap();
    assert!(matches!(panel.press(press("forget")).await, Next::Again));
    assert_eq!(buttons(&form(&panel)), ONLY_AGAIN);
    assert!(!profile.has_keys() && app.left() == 0);

    let app = profile.start().await;
    let mut panel = app.show().unwrap();
    assert_eq!(form(&panel)["title"], "Forgetting isn't finished");
    assert!(matches!(panel.press(press("retry")).await, Next::Close));
    assert_eq!(app.left(), 1);
    assert_eq!(profile.start().await.show().err(), Some("HUB_NOT_PAIRED"));
}

#[tokio::test]
async fn nothing_is_deleted_when_the_profiles_folder_takes_no_note() {
    let profile = Profile::alone().await;
    let app = profile.start().await;
    let mut panel = app.show().unwrap();
    fs::remove_dir(profile.folder()).unwrap();
    assert!(matches!(panel.press(press("forget")).await, Next::Again));
    let refused = form(&panel);
    assert_eq!(refused["title"], "Forget this hub?");
    assert!(has(&refused, "Nothing was deleted, because this computer"));
    assert_eq!(buttons(&refused), DECISION);
    assert!(profile.has_keys() && app.trust().admit().is_ok() && app.left() == 0);
    fs::create_dir(profile.folder()).unwrap();
    assert!(matches!(panel.press(press("forget")).await, Next::Close));
    assert!(!profile.has_keys() && app.left() == 1);
}

#[tokio::test]
async fn the_way_back_to_the_first_choice_can_be_tried_again() {
    let profile = Profile::alone().await;
    let app = profile.start().await;
    app.failures
        .lock()
        .unwrap()
        .extend(["HUB_MODE_FIXED", "HUB_ENDING"]);
    let mut panel = app.show().unwrap();
    for (action, code) in [("forget", "HUB_MODE_FIXED"), ("retry", "HUB_ENDING")] {
        assert!(matches!(panel.press(press(action)).await, Next::Again));
        let stuck = form(&panel);
        assert_eq!(stuck["title"], "The hub is forgotten");
        assert!(has(&stuck, code) && !profile.has_keys());
        assert_eq!(buttons(&stuck), ONLY_AGAIN);
    }
    assert!(matches!(panel.press(press("retry")).await, Next::Close));
    assert_eq!(app.left(), 3);
}

#[tokio::test]
async fn an_old_window_forgets_no_new_pairing() {
    let (profile, key) = (Profile::new(), HubKey::new());
    let app = profile.start().await;
    let trust = app.trust();
    pair(&trust, &key).await;
    let (mut old, mut idle) = (app.show().unwrap(), app.show().unwrap());
    trust.forget().await.unwrap();
    assert!(matches!(idle.refresh(), Some(Next::Close)));
    pair(&trust, &key).await;
    let kept = profile.records.record(PROFILE).unwrap().unwrap();

    assert!(matches!(old.press(press("forget")).await, Next::Again));
    assert!(has(&form(&old), "The pairing changed while this window"));
    assert_eq!(buttons(&form(&old)), DECISION);
    assert!(profile.records.record(PROFILE).unwrap().unwrap() == kept);
    assert!(trust.admit().is_ok() && app.left() == 0);
    assert!(matches!(idle.refresh(), Some(Next::Again)));
    assert!(has(&form(&idle), "Nothing was deleted."));
    // Now it is this pairing that the owner sees.
    assert!(matches!(old.press(press("forget")).await, Next::Close));
    assert!(!profile.has_keys() && app.left() == 1);
}

#[tokio::test]
async fn forgetting_goes_on_when_its_window_closes() {
    let profile = Profile::alone().await;
    let app = profile.start().await;
    let running = app.trust().admit().unwrap();
    let mut panel = app.show().unwrap();
    let pressed = timeout(Duration::from_millis(300), panel.press(press("forget"))).await;
    assert!(pressed.is_err() && profile.has_keys());
    panel.closed();
    drop(panel);
    let panel = app.show().unwrap();
    assert_eq!(buttons(&form(&panel)), ONLY_AGAIN);
    drop(running);
    timeout(Duration::from_secs(10), async {
        while app.left() == 0 {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the app stayed with a forgotten hub");
    assert!(!profile.has_keys());
    assert_eq!(app.trust().standing(), HubStanding::Unpaired);
}

#[tokio::test]
async fn locked_keys_are_explained_and_nothing_can_be_forgotten() {
    let profile = Profile::alone().await;
    profile.records.fail_reads(true).unwrap();
    let app = profile.start().await;
    let mut panel = app.show().unwrap();
    let locked = form(&panel);
    assert_eq!(locked["title"], "This computer's keys are locked");
    assert!(has(&locked, "Nothing is deleted.") && has(&locked, "STORE_UNAVAILABLE"));
    let choices = [("cancel", "Close", "plain"), ("retry", "Try again", "main")];
    assert_eq!(buttons(&locked), choices);
    assert_eq!(locked["waiting"], true);
    assert!(panel.refresh().is_none());
    assert!(matches!(panel.press(press("forget")).await, Next::Again));

    assert!(matches!(panel.press(press("retry")).await, Next::Again));
    assert_eq!(form(&panel)["problem"], "The keys are still locked.");
    assert_eq!(app.retries.load(Ordering::SeqCst), 1);
    let mut waiting = app.show().unwrap();
    profile.records.fail_reads(false).unwrap();
    let started = Instant::now();
    assert!(matches!(panel.press(press("retry")).await, Next::Close));
    assert!(started.elapsed() < Duration::from_secs(4));
    assert!(matches!(waiting.refresh(), Some(Next::Close)));
    assert!(app.trust().admit().is_ok() && app.left() == 0);
    assert!(matches!(
        opened(&profile.records, PROFILE).await.standing(),
        HubStanding::Paired(_)
    ));
}

#[tokio::test]
async fn keys_that_were_never_opened_are_explained_once_that_was_tried() {
    let app = Arc::new(App::default());
    assert_eq!(app.show().err(), Some("HUB_FORGET_UNAVAILABLE"));
    *app.refusal.lock().unwrap() = Some(StoreError::Unavailable);
    let mut panel = app.show().unwrap();
    assert_eq!(form(&panel)["title"], "This computer's keys are locked");
    assert!(matches!(panel.press(press("retry")).await, Next::Again));
    assert!(has(&form(&panel), "(HUB_NOT_STARTED)"));
    *app.refusal.lock().unwrap() = None;
    assert!(panel.refresh().is_none(), "the app still looks for them");
    let profile = Profile::new();
    *app.client.lock().unwrap() = profile.start().await.client();
    assert!(matches!(panel.refresh(), Some(Next::Close)));
}

#[tokio::test]
async fn a_damaged_record_can_only_be_kept_or_forgotten() {
    let profile = Profile::new();
    profile
        .records
        .replace_record(PROFILE, b"not a record")
        .unwrap();
    profile.records.fail_reads(true).unwrap();
    let app = profile.start().await;
    let mut panel = app.show().unwrap();
    profile.records.fail_reads(false).unwrap();
    // Unlocking shows that something else is wrong.
    assert!(matches!(panel.press(press("retry")).await, Next::Again));
    let damaged = form(&panel);
    assert_eq!(damaged["title"], "The stored keys can't be used");
    assert!(has(&damaged, "STORE_CORRUPT"));
    assert_eq!(buttons(&damaged), DECISION);
    assert_eq!(damaged["waiting"], false);
    assert!(matches!(panel.press(press("forget")).await, Next::Close));
    assert!(!profile.has_keys() && app.left() == 1);
}

#[tokio::test]
async fn without_a_window_nothing_is_asked_or_forgotten() {
    let profile = Profile::alone().await;
    let app = profile.start().await;
    let host: Arc<dyn Host> = app.clone();
    for (refusal, told) in [
        ("DYTEST_WINDOW", "HUB_FORGET_WINDOW_UNAVAILABLE"),
        ("PANEL_BUSY", "PANEL_BUSY"),
    ] {
        assert_eq!(open(&host, |_| Err(refusal)), Err(told));
    }
    assert!(profile.has_keys() && app.trust().admit().is_ok() && app.left() == 0);
}
