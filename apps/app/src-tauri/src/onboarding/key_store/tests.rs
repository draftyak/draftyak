use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use super::{KeyStorePanel, System, THIS};
use crate::{
    approval::panel::Panel,
    onboarding::fixture::{again, closed, press, shown},
};

fn panel(starts: &Arc<AtomicUsize>) -> KeyStorePanel {
    let starts = starts.clone();
    let start = move || match starts.fetch_add(1, Ordering::SeqCst) {
        0 => Err("DYTEST_START"),
        _ => Ok(()),
    };
    KeyStorePanel::new(Arc::new(start), false)
}

#[test]
fn each_system_names_its_own_store_and_what_helps() {
    let mut panel = panel(&Arc::default());
    assert_eq!(panel.system, THIS);
    for (system, words) in [
        (
            System::Linux,
            [
                "is locked",
                "no keyring yet",
                "gnome-keyring",
                "sign in again",
                "KWallet",
            ]
            .as_slice(),
        ),
        (
            System::Mac,
            &["login keychain", "is locked", "unlock", "allow"],
        ),
        (
            System::Windows,
            &["Credential Manager", "Control Panel", "restart"],
        ),
    ] {
        panel.system = system;
        let form = shown(&panel);
        let text = form["blocks"].to_string();
        assert!(words.iter().all(|word| text.contains(word)), "{text}");
        // The same window comes up for a hub that has long been in use.
        assert!(!text.contains("set up"), "{text}");
        assert_eq!(form["buttons"][0]["label"], "Try again");
    }
}

#[tokio::test]
async fn trying_again_starts_what_failed_and_says_when_it_can_not() {
    let starts = Arc::<AtomicUsize>::default();
    let mut first = panel(&starts);
    assert!(shown(&first)["problem"].is_null());
    again(first.press(press("again", &[], &[])).await);
    let problem = shown(&first)["problem"].as_str().unwrap().to_owned();
    assert!(problem.contains("DYTEST_START"));
    closed(first.press(press("again", &[], &[])).await);
    assert_eq!(starts.load(Ordering::SeqCst), 2);

    let next = KeyStorePanel::new(Arc::new(|| Ok(())), true);
    assert_eq!(shown(&next)["problem"], "It still doesn't work.");
}

#[tokio::test]
async fn closing_and_unknown_presses_start_nothing() {
    let starts = Arc::<AtomicUsize>::default();
    let mut panel = panel(&starts);
    again(panel.press(press("set", &[], &[])).await);
    closed(panel.press(press("later", &[], &[])).await);
    assert_eq!(starts.load(Ordering::SeqCst), 0);
}
