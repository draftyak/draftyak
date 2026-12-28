use std::{fs, sync::Arc, sync::atomic::Ordering};

use serde_json::{Value, json};

use super::PinPanel;
use crate::{
    approval::panel::{Next, Panel},
    autostart::{Autostart, Blocked, Entry, Registrar},
    onboarding::fixture::{
        CODES, Scene, again, closed, followed, press, refusal, shown, standing, vector_code,
    },
    transport_adapter::tests::hub::Hub,
};

const PIN: &str = "271828";
const OTHER: &str = "314159";

async fn set(panel: &mut PinPanel, pin: &str, repeated: &str) -> Next {
    let typed = [("pin", pin), ("again", repeated)];
    panel
        .press(press("set", &typed, &[("autostart", true)]))
        .await
}
fn problem(panel: &PinPanel) -> String {
    let form = shown(panel);
    form["problem"].as_str().unwrap_or_default().to_owned()
}
/// The paths that the hub was asked for, in order. The hub must have seen nothing else.
fn asked(hub: Hub, requests: usize) -> Vec<Value> {
    let seen = (0..requests).map(|_| hub.event("request")).collect();
    let counts = hub.stop();
    assert_eq!((counts.requests as usize, counts.unexpected), (requests, 0));
    seen
}
fn paths(requests: &[Value]) -> Vec<&str> {
    let paths = requests.iter().map(|request| request["path"].as_str());
    paths.map(Option::unwrap).collect()
}

#[tokio::test]
async fn the_first_pin_goes_out_once_and_the_hubs_own_answer_ends_the_setup() {
    let scene = Scene::new();
    let script = json!([standing(true), standing(true)]);
    let (client, hub) = scene.client(script).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    let form = shown(&panel);
    assert_eq!(form["title"], "Set your PIN");
    let secrets = [&form["blocks"][1], &form["blocks"][2]];
    for (secret, label) in secrets.into_iter().zip(["PIN", "PIN again"]) {
        assert_eq!(secret["kind"], "secret");
        assert_eq!(secret["label"], label);
        assert_eq!(
            (&secret["digits"], &secret["max"]),
            (&json!(true), &json!(64))
        );
    }
    assert_eq!(form["blocks"][3]["label"], "Start DraftYak when I sign in");
    assert_eq!(form["blocks"][3]["on"], true);

    let next = followed(set(&mut panel, PIN, PIN).await);
    assert_eq!(shown(&*next)["title"], "Your recovery code");
    assert_eq!(shown(&*next)["blocks"][1]["groups"], json!(vector_code().1));
    let requests = asked(hub, 2);
    assert_eq!(
        paths(&requests),
        ["/device/v1/bootstrap", "/device/v1/status"]
    );
    assert_eq!(requests[0]["method"], "POST");
    assert_eq!(requests[0]["body"], format!(r#"{{"pin":"{PIN}"}}"#));
    assert_eq!(scene.entry.calls(), ["write", "write", "allow"]);
    // No later start may carry the code, because the hub has an owner now.
    assert_eq!(scene.kept().unwrap()[0], 2);
}

#[tokio::test]
async fn a_pin_that_does_not_fit_never_leaves_the_window() {
    let scene = Scene::new();
    let (client, hub) = scene.client(json!([])).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    let long = "1".repeat(65);
    for (pin, repeated, words) in [
        ("", "", "6 to 64 digits"),
        ("27182", "27182", "6 to 64 digits"),
        (long.as_str(), long.as_str(), "6 to 64 digits"),
        ("27182a", "27182a", "6 to 64 digits"),
        ("27 828", "27 828", "6 to 64 digits"),
        ("２７１８２８", "２７１８２８", "6 to 64 digits"),
        (PIN, OTHER, "differ"),
        (PIN, "", "differ"),
        (PIN, "2718281", "differ"),
    ] {
        again(set(&mut panel, pin, repeated).await);
        assert!(problem(&panel).contains(words), "{pin}");
    }
    let missing = [("pin", PIN)];
    again(panel.press(press("set", &missing, &[])).await);
    assert!(problem(&panel).contains("differ"));
    assert_eq!(asked(hub, 0), Vec::<Value>::new());
    assert_eq!(scene.kept().unwrap()[0], 1);
}

#[tokio::test]
async fn a_lost_answer_is_read_back_and_the_pin_never_sent_again() {
    for lost in [json!({ "drop": true }), refusal(503, "UNAVAILABLE")] {
        let scene = Scene::new();
        let gone = json!({ "drop": true });
        let script = json!([lost, gone, gone, standing(true)]);
        let (client, hub) = scene.client(script).await;
        let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
        again(set(&mut panel, PIN, PIN).await);
        assert_eq!(shown(&panel)["title"], "Was your PIN set?");
        assert_eq!(problem(&panel), "");
        // The form offers no second PIN, so a late press of the first one does nothing.
        again(set(&mut panel, PIN, PIN).await);
        again(panel.press(press("check", &[], &[])).await);
        assert!(problem(&panel).contains("doesn't answer"));
        let next = followed(panel.press(press("check", &[], &[])).await);
        assert_eq!(shown(&*next)["title"], "Your recovery code");
        let status = "/device/v1/status";
        let requests = asked(hub, 4);
        assert_eq!(
            paths(&requests),
            ["/device/v1/bootstrap", status, status, status]
        );
    }
}

#[tokio::test]
async fn a_pin_that_the_hub_took_late_counts_and_not_the_one_typed_after_it() {
    let scene = Scene::new();
    let script = json!([
        { "drop": true },
        standing(false),
        refusal(409, "STALE"),
        standing(true)
    ]);
    let (client, hub) = scene.client(script).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    again(set(&mut panel, PIN, PIN).await);
    assert!(problem(&panel).contains("no PIN yet"));
    assert_eq!(shown(&panel)["title"], "Set your PIN");
    let next = followed(set(&mut panel, OTHER, OTHER).await);
    let text = shown(&*next).to_string();
    assert!(text.contains("the PIN of your first try"));
    assert!(!text.contains(PIN) && !text.contains(OTHER));
    asked(hub, 4);
}

#[tokio::test]
async fn a_second_first_pin_is_refused_and_said_plainly() {
    // The hub took this code, and an earlier run of the app may have set the PIN. Or it has both from
    // elsewhere, and then this code opens nothing.
    for (stage, title) in [(2, "Your recovery code"), (1, "DraftYak is ready")] {
        let scene = Scene::new();
        scene.keep(stage, &vector_code().0);
        let script = json!([refusal(409, "STALE"), standing(true)]);
        let (client, hub) = scene.client(script).await;
        let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
        let next = shown(&*followed(set(&mut panel, PIN, PIN).await));
        assert_eq!(next["title"], title);
        assert!(next.to_string().contains("already had its PIN"));
        assert_eq!(scene.kept().is_some(), stage == 2);
        asked(hub, 2);
    }

    let scene = Scene::new();
    let script = json!([refusal(409, "STALE"), standing(false)]);
    let (client, hub) = scene.client(script).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    again(set(&mut panel, PIN, PIN).await);
    assert_eq!(shown(&panel)["title"], "Your hub already has a PIN");
    assert!(shown(&panel).to_string().contains("another device"));
    assert_eq!(scene.kept(), None);
    asked(hub, 2);
}

#[tokio::test]
async fn every_refusal_has_its_words_and_leaves_the_pin_to_set() {
    let scene = Scene::new();
    let refusals = [
        (
            403,
            "FORBIDDEN",
            "doesn't take its first PIN from this computer",
        ),
        (403, "PIN_INVALID", "came from a backup"),
        (429, "PIN_LOCKED", "15 minutes"),
        (403, "POLICY_DENIED", "POLICY_DENIED"),
    ];
    let script: Vec<_> = refusals
        .iter()
        .map(|(status, code, _)| refusal(*status, code))
        .collect();
    let (client, hub) = scene.client(json!(script)).await;
    let mut panel = PinPanel::open(scene.tools(client.clone())).await.unwrap();
    for (_, code, words) in refusals {
        again(set(&mut panel, PIN, PIN).await);
        assert!(
            problem(&panel).contains(words),
            "{code}: {}",
            problem(&panel)
        );
        assert_eq!(shown(&panel)["title"], "Set your PIN");
    }
    asked(hub, 4);

    // The hub went away: nothing was sent, so the PIN can simply be typed again.
    again(set(&mut panel, PIN, PIN).await);
    assert!(problem(&panel).contains("doesn't answer, so the PIN wasn't set"));
    assert_eq!(shown(&panel)["title"], "Set your PIN");
}

#[tokio::test]
async fn a_hub_without_a_recovery_code_gets_no_owner() {
    let scene = Scene::new();
    let file = scene.folder.join("mk.recovery");
    let (client, hub) = scene.client(json!([])).await;
    let mut typed = PinPanel::open(scene.tools(client.clone())).await.unwrap();
    fs::remove_file(&file).unwrap();
    again(set(&mut typed, PIN, PIN).await);
    assert_eq!(shown(&typed)["title"], "The hub has to start once more");
    again(set(&mut typed, PIN, PIN).await);

    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    assert_eq!(shown(&panel)["title"], "The hub has to start once more");
    assert_eq!(scene.kept().unwrap()[0], 1);
    closed(panel.press(press("restart", &[], &[])).await);
    assert_eq!(scene.restarts.load(Ordering::SeqCst), 1);
    assert_eq!(asked(hub, 0), Vec::<Value>::new());
}

#[tokio::test]
async fn a_hub_whose_code_nobody_has_gets_no_owner() {
    let scene = Scene::new();
    scene.codes.remove_record(CODES).unwrap();
    let (client, hub) = scene.client(json!([])).await;
    let tools = scene.tools(client);
    let panel = PinPanel::open(tools.clone()).await.unwrap();
    assert_eq!(shown(&panel)["title"], "The hub has to start once more");
    // It opened with a code that isn't its own, which it does only for an owner.
    assert!(tools.recovery.code_for_start(true).unwrap().is_some());
    let mut panel = PinPanel::open(tools).await.unwrap();
    let form = shown(&panel);
    assert_eq!(form["title"], "Your hub already has a PIN");
    assert_eq!(form["buttons"].as_array().unwrap().len(), 1);
    again(set(&mut panel, PIN, PIN).await);
    closed(panel.press(press("later", &[], &[])).await);
    asked(hub, 0);
}

#[tokio::test]
async fn a_hub_that_ignores_its_code_is_not_started_for_ever() {
    let scene = Scene::new();
    fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
    let (client, hub) = scene.client(json!([])).await;
    let tools = scene.tools(client);
    for title in [
        "The hub has to start once more",
        "Your hub already has a PIN",
    ] {
        let panel = PinPanel::open(tools.clone()).await.unwrap();
        assert_eq!(shown(&panel)["title"], title);
        assert!(tools.recovery.code_for_start(true).unwrap().is_some());
    }
    asked(hub, 0);
}

#[tokio::test]
async fn a_password_store_that_locks_meanwhile_keeps_the_pin_from_the_hub() {
    let scene = Scene::new();
    let (client, hub) = scene.client(json!([])).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    scene.codes.fail_reads(true).unwrap();
    again(set(&mut panel, PIN, PIN).await);
    assert!(problem(&panel).contains("STORE_UNAVAILABLE"));
    assert_eq!(shown(&panel)["title"], "Set your PIN");
    asked(hub, 0);
}

struct Stubborn;
impl Registrar for Stubborn {
    fn entry(&self) -> Result<Entry, &'static str> {
        Ok(Entry::On)
    }
    fn write(&self) -> Result<(), &'static str> {
        Err("DYTEST_ENTRY")
    }
    fn allow(&self) -> Result<(), &'static str> {
        Err("DYTEST_ENTRY")
    }
    fn remove(&self) -> Result<(), &'static str> {
        Err("DYTEST_ENTRY")
    }
}

#[tokio::test]
async fn the_box_follows_the_owner_and_never_stops_the_setup() {
    let scene = Scene::new();
    let script = json!([
        refusal(403, "POLICY_DENIED"),
        standing(true),
        standing(true)
    ]);
    let (client, hub) = scene.client(script).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    let typed = [("pin", PIN), ("again", PIN)];
    let off = || press("set", &typed, &[("autostart", false)]);
    again(panel.press(off()).await);
    assert_eq!(shown(&panel)["blocks"][3]["on"], false);
    let next = followed(panel.press(off()).await);
    assert!(!shown(&*next).to_string().contains("sign in"));
    assert_eq!(scene.entry.calls(), ["write", "remove", "remove"]);
    asked(hub, 3);

    let scene = Scene::new();
    let (client, hub) = scene.client(json!([standing(true), standing(true)])).await;
    let mut tools = scene.tools(client);
    let stubborn = Autostart::new(Ok(Box::new(Stubborn)), scene.folder.join("chosen"));
    tools.autostart = Some(Arc::new(stubborn));
    let mut panel = PinPanel::open(tools).await.unwrap();
    let next = followed(panel.press(off()).await);
    assert!(
        shown(&*next)
            .to_string()
            .contains("couldn't change whether")
    );
    asked(hub, 2);
}

#[tokio::test]
async fn a_computer_that_cannot_start_it_says_why_instead_of_a_box() {
    let scene = Scene::new();
    let (client, _hub) = scene.client(json!([])).await;
    let mut tools = scene.tools(client);
    let blocked = Autostart::new(Err(Blocked::Elevated), scene.folder.join("chosen"));
    tools.autostart = Some(Arc::new(blocked));
    let form = shown(&PinPanel::open(tools.clone()).await.unwrap());
    assert_eq!(form["blocks"][3]["kind"], "text");
    let text = form["blocks"][3]["text"].as_str().unwrap();
    assert!(text.contains("not while running as administrator"));
    tools.autostart = None;
    let form = shown(&PinPanel::open(tools).await.unwrap());
    assert_eq!(form["blocks"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn the_pin_is_in_no_form_and_no_debug_output() {
    let scene = Scene::new();
    let script = json!([refusal(403, "FORBIDDEN"), { "drop": true }, { "drop": true }]);
    let (client, hub) = scene.client(script).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    for (pin, repeated) in [(PIN, OTHER), (PIN, PIN), (PIN, PIN)] {
        again(set(&mut panel, pin, repeated).await);
        let form = panel.form();
        let texts = [shown(&panel).to_string(), format!("{form:?}")];
        assert!(
            texts
                .iter()
                .all(|text| !text.contains(PIN) && !text.contains(OTHER))
        );
    }
    asked(hub, 3);
}

#[tokio::test]
async fn closing_sends_nothing() {
    let scene = Scene::new();
    let (client, hub) = scene.client(json!([])).await;
    let mut panel = PinPanel::open(scene.tools(client)).await.unwrap();
    let typed = [("pin", PIN), ("again", PIN)];
    closed(panel.press(press("later", &typed, &[])).await);
    again(panel.press(press("check", &typed, &[])).await);
    again(panel.press(press("restart", &typed, &[])).await);
    asked(hub, 0);
    assert_eq!(scene.restarts.load(Ordering::SeqCst), 0);
}
