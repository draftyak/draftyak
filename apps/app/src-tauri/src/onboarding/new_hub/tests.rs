use std::{
    fs,
    sync::{Arc, atomic::Ordering},
};

use serde_json::json;

use super::NewHubPanel;
use crate::{
    approval::panel::Panel,
    onboarding::fixture::{Scene, again, closed, press, shown},
    transport_adapter::HubClient,
    trust::HubStanding,
};

fn panel(scene: &Scene, client: &Arc<HubClient>) -> NewHubPanel {
    let tools = scene.tools(client.clone());
    NewHubPanel::new(Some(tools.client), tools.recovery, tools.restart)
}
fn paired(client: &HubClient) -> bool {
    matches!(client.trust().standing(), HubStanding::Paired(_))
}

#[tokio::test]
async fn trying_again_keeps_the_hub_and_its_pairing() {
    let scene = Scene::new();
    let (client, _hub) = scene.client(json!([])).await;
    let mut panel = panel(&scene, &client);
    let form = shown(&panel);
    assert_eq!(form["title"], "Your hub needs a fresh start");
    // Another try changes nothing by itself, so it isn't what the window proposes.
    assert_eq!(form["buttons"][0]["action"], "new");
    again(panel.press(press("set", &[], &[])).await);
    closed(panel.press(press("later", &[], &[])).await);
    assert_eq!(scene.restarts.load(Ordering::SeqCst), 0);
    closed(panel.press(press("again", &[], &[])).await);
    assert_eq!(scene.restarts.load(Ordering::SeqCst), 1);
    assert!(paired(&client));
    panel.recovery.code_for_start(true).unwrap();
    assert!(scene.folder.join("mk.recovery").exists());
}

#[tokio::test]
async fn a_new_hub_gets_a_new_code_and_a_new_pairing() {
    let scene = Scene::new();
    fs::write(scene.folder.join("draftyak.db"), "old").unwrap();
    let (client, _hub) = scene.client(json!([])).await;
    let mut panel = panel(&scene, &client);
    let old = scene.kept().unwrap();
    closed(panel.press(press("new", &[], &[])).await);
    assert!(!paired(&client));
    assert_eq!(scene.restarts.load(Ordering::SeqCst), 1);
    // Nothing moves before the old hub has ended.
    assert!(scene.folder.join("draftyak.db").exists());

    let code = panel.recovery.code_for_start(true).unwrap().unwrap();
    let kept = scene.kept().unwrap();
    assert_eq!(kept, [&[1], code.as_slice()].concat());
    assert_ne!(kept, old);
    for name in ["draftyak.db", "mk.recovery"] {
        assert!(!scene.folder.join(name).exists());
        assert!(scene.folder.join("replaced-hub-1").join(name).exists());
    }
}

#[tokio::test]
async fn a_pairing_that_stays_keeps_the_hub_too() {
    let scene = Scene::new();
    let (client, _hub) = scene.client(json!([])).await;
    scene.devices.ignore_removes(true).unwrap();
    let mut stuck = panel(&scene, &client);
    let tools = scene.tools(client.clone());
    let mut keyless = NewHubPanel::new(None, tools.recovery, tools.restart);
    for panel in [&mut stuck, &mut keyless] {
        again(panel.press(press("new", &[], &[])).await);
        let problem = shown(panel)["problem"].as_str().unwrap().to_owned();
        assert!(problem.contains("STORE_"), "{problem}");
        panel.recovery.code_for_start(true).unwrap();
    }
    assert_eq!(scene.restarts.load(Ordering::SeqCst), 0);
    assert!(scene.folder.join("mk.recovery").exists());
}
