use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use super::{KeyStorePanel, System, THIS};
use crate::{
    approval::panel::Panel,
    onboarding::fixture::{Scene, again, closed, press, shown},
};

fn panel(scene: &Scene, starts: &Arc<AtomicUsize>) -> KeyStorePanel {
    let starts = starts.clone();
    KeyStorePanel::new(
        scene.keeper(),
        Arc::new(move || match starts.fetch_add(1, Ordering::SeqCst) {
            0 => Err("DYTEST_START"),
            _ => Ok(()),
        }),
    )
}

#[test]
fn each_system_names_its_own_store_and_what_helps() {
    let scene = Scene::new();
    let mut panel = panel(&scene, &Arc::default());
    assert_eq!(panel.system, THIS);
    for (system, words) in [
        (System::Linux, ["gnome-keyring", "unlock", "KWallet"]),
        (System::Mac, ["login keychain", "unlock", "allow"]),
        (
            System::Windows,
            ["Credential Manager", "Control Panel", "restart"],
        ),
    ] {
        panel.system = system;
        let form = shown(&panel);
        let text = form["blocks"].to_string();
        assert!(words.iter().all(|word| text.contains(word)), "{text}");
        assert_eq!(form["buttons"][0]["label"], "Try again");
    }
}

#[tokio::test]
async fn trying_again_starts_the_hub_only_once_the_store_answers() {
    let scene = Scene::new();
    let starts = Arc::<AtomicUsize>::default();
    let mut panel = panel(&scene, &starts);
    scene.codes.fail_reads(true).unwrap();
    for _ in 0..2 {
        again(panel.press(press("again", &[], &[])).await);
        assert_eq!(shown(&panel)["problem"], "It still doesn't answer.");
    }
    assert_eq!(starts.load(Ordering::SeqCst), 0);
    scene.codes.fail_reads(false).unwrap();
    again(panel.press(press("again", &[], &[])).await);
    let problem = shown(&panel)["problem"].as_str().unwrap().to_owned();
    assert!(problem.contains("DYTEST_START"));
    closed(panel.press(press("again", &[], &[])).await);
    assert_eq!(starts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn closing_and_unknown_presses_start_nothing() {
    let scene = Scene::new();
    let starts = Arc::<AtomicUsize>::default();
    let mut panel = panel(&scene, &starts);
    again(panel.press(press("set", &[], &[])).await);
    closed(panel.press(press("later", &[], &[])).await);
    assert_eq!(starts.load(Ordering::SeqCst), 0);
}
