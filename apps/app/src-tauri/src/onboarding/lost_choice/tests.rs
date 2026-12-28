use std::{fs, sync::Arc};

use super::LostChoicePanel;
use crate::{
    approval::panel::Panel,
    autostart::tests::Folder,
    onboarding::{
        choice::{Choice, ChoiceRefusal},
        fixture::{again, closed, press, shown},
    },
    shell::Mode,
};

const DAMAGED: &str = "{\"v\":1,\"mode\":\"hub\"}";
const NEWER: &str = "{\"v\":2,\"mode\":\"hub\"}\n";
const GOOD: &str = "{\"v\":1,\"mode\":\"hub\"}\n";

fn stored(folder: &Folder, content: &str) -> Arc<Choice> {
    fs::write(folder.join("hub-mode.json"), content).unwrap();
    Arc::new(Choice::in_folder(&folder.join("")))
}

#[tokio::test]
async fn a_damaged_file_goes_only_when_its_owner_says_so() {
    let folder = Folder::new();
    let choice = stored(&folder, DAMAGED);
    let mut panel = LostChoicePanel::new(choice.clone(), false);
    assert!(shown(&panel).to_string().contains("as they were"));
    again(panel.press(press("set", &[], &[])).await);
    closed(panel.press(press("later", &[], &[])).await);
    assert_eq!(choice.read(), Err(ChoiceRefusal::Damaged));
    closed(panel.press(press("again", &[], &[])).await);
    assert_eq!(choice.read(), Ok(None));
}

#[tokio::test]
async fn a_file_that_a_version_of_the_app_can_read_stays() {
    let folder = Folder::new();
    let choice = stored(&folder, NEWER);
    let mut newer = LostChoicePanel::new(choice.clone(), true);
    let form = shown(&newer);
    assert_eq!(form["buttons"].as_array().unwrap().len(), 1);
    assert!(form.to_string().contains("Install the newest DraftYak"));
    again(newer.press(press("again", &[], &[])).await);
    assert!(shown(&newer)["problem"].is_null());

    // The window was made for a damaged file, and another one is there meanwhile.
    let mut old = LostChoicePanel::new(choice.clone(), false);
    again(old.press(press("again", &[], &[])).await);
    let problem = shown(&old)["problem"].as_str().unwrap().to_owned();
    assert!(problem.contains("HUB_MODE_NEWER"));
    assert_eq!(choice.read(), Err(ChoiceRefusal::Newer));
    let choice = stored(&folder, GOOD);
    closed(old.press(press("again", &[], &[])).await);
    assert_eq!(choice.read(), Ok(Some(Mode::Hub)));
}
