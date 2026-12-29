use std::{
    fs,
    sync::{Arc, OnceLock},
};

use serde_json::json;

use super::{Binding, RecoveryKeeper, after_pin, question, unconfirmed};
use crate::{
    approval::panel::Panel,
    onboarding::fixture::{CODES, Scene, again, closed, followed, press, shown, vector_code},
};

/// A hub that has its owner, who hasn't confirmed the code yet.
fn owned() -> Scene {
    let scene = Scene::new();
    scene.keep(2, &vector_code().0);
    scene
}
/// The panel right after the PIN.
async fn panel(scene: &Scene) -> Box<dyn Panel> {
    after_pin(&scene.keeper(), vec!["A note."]).await
}
/// The panel of a later start.
async fn later(scene: &Scene) -> Box<dyn Panel> {
    let panel = unconfirmed(&scene.keeper()).await;
    panel.expect("a code waits for its owner")
}
fn holds_no_group(text: &str) -> bool {
    let (_, groups) = vector_code();
    groups.iter().all(|group| !text.contains(group.as_str()))
}
/// The groups that the form asks for, counted from zero.
fn asked(panel: &dyn Panel) -> [usize; 2] {
    let form = shown(panel);
    [1, 2].map(|at| {
        let label = form["blocks"][at]["label"].as_str().unwrap();
        label
            .strip_prefix("Group ")
            .unwrap()
            .parse::<usize>()
            .unwrap()
            - 1
    })
}

#[test]
fn every_start_before_the_owner_carries_the_same_code_and_none_does_afterwards() {
    let scene = Scene::new();
    scene.codes.remove_record(CODES).unwrap();
    let keeper = scene.keeper();
    let first = keeper.code_for_start(false).unwrap().unwrap();
    for hub_there in [false, true, true] {
        let code = scene.keeper().code_for_start(hub_there).unwrap();
        assert_eq!(code.unwrap(), first);
    }
    assert_eq!([(); 2].map(|()| keeper.settle().unwrap()), [false, true]);
    assert!(keeper.code_for_start(true).unwrap().is_none());
    // The folder was emptied, so the next hub starts without an owner.
    assert_eq!(keeper.code_for_start(false).unwrap().unwrap(), first);
    assert!(keeper.code_for_start(true).unwrap().is_some());

    keeper.forget().unwrap();
    assert!(keeper.code_for_start(true).unwrap().is_none());
    assert_eq!(scene.kept(), None);
}

#[test]
fn a_store_that_fails_stops_every_start_and_damage_stops_none() {
    let scene = Scene::new();
    let refused = |hub_there| scene.keeper().code_for_start(hub_there).map(|_| ());
    scene.codes.fail_reads(true).unwrap();
    assert_eq!(refused(false), Err("STORE_UNAVAILABLE"));
    assert_eq!(refused(true), Err("STORE_UNAVAILABLE"));
    scene.codes.fail_reads(false).unwrap();
    scene.keep(9, &[1; 20]);
    assert!(scene.keeper().code_for_start(true).unwrap().is_none());
    // No hub holds the damaged code, so a new hub gets another one.
    let fresh = scene.keeper().code_for_start(false).unwrap().unwrap();
    assert_eq!(scene.kept(), Some([&[1], fresh.as_slice()].concat()));
}

#[test]
fn a_hub_without_its_recovery_file_starts_once_more_before_it_gets_an_owner() {
    let scene = Scene::new();
    let file = scene.folder.join("mk.recovery");
    assert_eq!(scene.keeper().binding(), Ok(Binding::Bound));
    for length in [0, 93, 95] {
        scene.hub_file(length);
        assert_eq!(scene.keeper().binding(), Ok(Binding::StartAgain));
    }
    fs::remove_file(&file).unwrap();
    for damaged in [false, true] {
        scene.codes.remove_record(CODES).unwrap();
        if damaged {
            scene.keep(9, &[1; 20]);
        }
        let keeper = scene.keeper();
        assert_eq!(keeper.binding(), Ok(Binding::StartAgain));
        let kept = scene.kept().expect("a code waits for the next start");
        let sent = keeper.code_for_start(true).unwrap().unwrap();
        assert_eq!(kept, [&[1], sent.as_slice()].concat());
    }
    let kept = scene.kept();
    fs::create_dir(&file).unwrap();
    assert_eq!(scene.keeper().binding(), Ok(Binding::StartAgain));
    assert_eq!(scene.kept(), kept);

    let codes = scene.codes.clone();
    let lost = RecoveryKeeper::new(move || codes.open_recovery_code(CODES), || None);
    assert_eq!(lost.binding(), Err("DESKTOP_PROFILE_UNAVAILABLE"));
}

#[test]
fn a_hub_whose_code_is_gone_shows_at_its_next_start_whether_it_has_an_owner() {
    let scene = Scene::new();
    for damaged in [false, true] {
        scene.codes.remove_record(CODES).unwrap();
        if damaged {
            scene.keep(9, &[1; 20]);
        }
        let (kept, keeper) = (scene.kept(), scene.keeper());
        assert!(keeper.code_for_start(true).unwrap().is_none());
        assert_eq!(keeper.binding(), Ok(Binding::StartAgain));
        // The supervisor tries a start that fails several times, and each has to ask.
        let asked = [(); 3].map(|()| keeper.code_for_start(true).unwrap().unwrap());
        assert!(asked[0] != asked[1] && asked[1] != asked[2]);
        assert_eq!(scene.kept(), kept);
        assert_eq!(keeper.binding(), Ok(Binding::Owned));

        // The hub lost its file meanwhile, so it could take a code, and gets none that is unknown.
        fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
        assert!(keeper.code_for_start(true).unwrap().is_none());
        scene.hub_file(94);
    }
}

#[test]
fn a_hub_that_was_ready_without_taking_its_code_has_an_owner() {
    let scene = Scene::new();
    fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
    let keeper = scene.keeper();
    assert_eq!(keeper.binding(), Ok(Binding::StartAgain));
    for _ in 0..2 {
        assert!(keeper.code_for_start(true).unwrap().is_some());
        assert_eq!(keeper.binding(), Ok(Binding::Owned));
    }
    // This start made the file.
    scene.hub_file(94);
    assert_eq!(keeper.binding(), Ok(Binding::Bound));
}

#[test]
fn a_new_hub_starts_beside_the_files_of_the_old_one() {
    let scene = Scene::new();
    let hub = [
        ".backup-delivery-1",
        ".backup-image-1",
        "DraftYak.db",
        "draftyak.db-wal",
        "draftyak.db.unfinished",
        "draftyak.db.unfinished-shm",
        "ext-gmail.db",
        "ext-gmail.db-shm",
    ];
    let others = [
        ".backup-delivery-",
        ".backup-image-",
        "draftyak.db.txt",
        "draftyak.db.unfinished.txt",
        "ext-.db",
        "ext-notes.txt",
        "hub-mode.json",
    ];
    for name in hub.iter().chain(&others) {
        fs::write(scene.folder.join(name), name).unwrap();
    }
    for name in ["plugins", "plugin-data"] {
        fs::create_dir(scene.folder.join(name)).unwrap();
        fs::write(scene.folder.join(name).join("one"), "").unwrap();
    }
    fs::create_dir(scene.folder.join("replaced-hub-1")).unwrap();
    let keeper = scene.keeper();
    keeper.begin_anew();
    let code = keeper.code_for_start(true).unwrap().unwrap();
    assert_ne!(*code, vector_code().0);
    let place = scene.folder.join("replaced-hub-2");
    for name in hub
        .iter()
        .chain(&["mk.recovery", "plugins/one", "plugin-data/one"])
    {
        assert!(!scene.folder.join(name).exists(), "{name}");
        assert!(place.join(name).exists(), "{name}");
    }
    assert!(others.iter().all(|name| scene.folder.join(name).exists()));

    // That was for one start only.
    scene.hub_file(94);
    assert_eq!(keeper.code_for_start(true).unwrap(), Some(code));
    assert!(scene.folder.join("mk.recovery").exists());
}

#[test]
fn a_move_that_was_cut_off_is_undone_or_complete_at_the_next_start() {
    let scene = Scene::new();
    let at = |name: &str| scene.folder.join(name);
    let moving = at("replaced-hub-unfinished");
    let start = |hub_there| {
        let code = scene.keeper().code_for_start(hub_there).unwrap().unwrap();
        assert_eq!(*code, vector_code().0);
        assert!(!moving.exists());
    };
    // The file for the code was still to come.
    fs::create_dir(&moving).unwrap();
    fs::write(moving.join("draftyak.db"), "old").unwrap();
    start(true);
    assert_eq!(fs::read(at("draftyak.db")).unwrap(), b"old");
    assert!(at("mk.recovery").exists());

    fs::create_dir(&moving).unwrap();
    for name in ["draftyak.db", "mk.recovery"] {
        fs::rename(at(name), moving.join(name)).unwrap();
    }
    start(false);
    for name in ["draftyak.db", "mk.recovery"] {
        assert!(!at(name).exists() && at("replaced-hub-1").join(name).exists());
    }

    // Somebody else put another database in the place of the old one.
    fs::create_dir(&moving).unwrap();
    fs::write(moving.join("draftyak.db"), "old").unwrap();
    fs::write(at("draftyak.db"), "new").unwrap();
    start(true);
    assert_eq!(fs::read(at("draftyak.db")).unwrap(), b"new");
    let old = at("replaced-hub-2").join("draftyak.db");
    assert_eq!(fs::read(old).unwrap(), b"old");
}

// Only Windows keeps a file in its place while another program has it open.
#[cfg(windows)]
#[test]
fn a_hub_whose_files_can_not_all_be_moved_keeps_every_one() {
    use std::os::windows::fs::OpenOptionsExt;

    let scene = Scene::new();
    let names = ["draftyak.db", "mk.recovery", "snapshots"];
    fs::write(scene.folder.join(names[0]), "").unwrap();
    fs::create_dir(scene.folder.join(names[2])).unwrap();
    let place = scene.folder.join("replaced-hub-1");
    let (keeper, kept) = (scene.keeper(), scene.kept());
    // The last one lets its file move, but not the folder that the file is in.
    for (name, shared) in [(names[0], 0), (names[1], 0), (names[0], 5)] {
        let mut options = fs::OpenOptions::new();
        let options = options.read(true).share_mode(shared);
        let open = options.open(scene.folder.join(name));
        keeper.begin_anew();
        let refused = keeper.code_for_start(true).map(|_| ());
        assert_eq!(refused, Err("HUB_FOLDER_NOT_CLEARED"));
        assert!(names.iter().all(|name| scene.folder.join(name).exists()));
        assert!(!place.exists());
        assert!(!scene.folder.join("replaced-hub-unfinished").exists());
        assert_eq!(scene.kept(), kept);
        drop(open.unwrap());
    }
    keeper.begin_anew();
    keeper.code_for_start(true).unwrap();
    assert!(names.iter().all(|name| place.join(name).exists()));
}

#[test]
fn what_a_first_start_left_that_was_cut_off_is_out_of_the_way_of_a_new_hub() {
    let scene = Scene::new();
    let left = scene.folder.join("draftyak.db.unfinished");
    fs::write(&left, "unused").unwrap();
    let keeper = scene.keeper();
    // A hub that is there deals with it by itself.
    let code = keeper.code_for_start(true).unwrap();
    assert!(left.exists());
    assert_eq!(keeper.code_for_start(false).unwrap(), code);
    assert!(!left.exists());
    let place = scene.folder.join("replaced-hub-1");
    assert!(place.join("draftyak.db.unfinished").exists());
    assert!(scene.folder.join("mk.recovery").exists());
    // Without it there is nothing to move and no folder to make.
    keeper.code_for_start(false).unwrap();
    assert!(!scene.folder.join("replaced-hub-2").exists());
}

#[test]
fn a_new_hub_that_is_asked_for_during_a_start_comes_with_the_next_one() {
    let scene = Scene::new();
    let (codes, folder) = (scene.codes.clone(), scene.folder.join(""));
    let own = Arc::new(OnceLock::<Arc<RecoveryKeeper>>::new());
    let asking = own.clone();
    let keeper = RecoveryKeeper::new(
        move || {
            if let Some(keeper) = asking.get() {
                keeper.begin_anew();
            }
            codes.open_recovery_code(CODES)
        },
        move || Some(folder.clone()),
    );
    let keeper = own.get_or_init(|| Arc::new(keeper));
    keeper.code_for_start(true).unwrap();
    assert!(scene.folder.join("mk.recovery").exists());
    keeper.code_for_start(true).unwrap();
    assert!(!scene.folder.join("mk.recovery").exists());
}

#[test]
fn a_hub_that_can_not_be_moved_does_not_start() {
    let scene = Scene::new();
    let (codes, kept) = (scene.codes.clone(), scene.kept());
    let keeper = RecoveryKeeper::new(move || codes.open_recovery_code(CODES), || None);
    keeper.begin_anew();
    let refused = keeper.code_for_start(true).map(|_| ());
    assert_eq!(refused, Err("DESKTOP_PROFILE_UNAVAILABLE"));
    let (codes, missing) = (scene.codes.clone(), scene.folder.join("missing"));
    let keeper = RecoveryKeeper::new(
        move || codes.open_recovery_code(CODES),
        move || Some(missing.clone()),
    );
    assert!(keeper.code_for_start(false).unwrap().is_some());
    keeper.begin_anew();
    let refused = keeper.code_for_start(true).map(|_| ());
    assert_eq!(refused, Err("HUB_FOLDER_NOT_CLEARED"));
    assert_eq!(scene.kept(), kept);
}

#[tokio::test]
async fn the_code_is_shown_until_two_groups_come_back_and_never_again() {
    let scene = owned();
    let (_, groups) = vector_code();
    let mut panel = panel(&scene).await;
    let form = shown(&*panel);
    assert_eq!(form["title"], "Your recovery code");
    assert_eq!(form["blocks"][0]["text"], "A note.");
    assert_eq!(form["blocks"][2]["kind"], "code");
    assert_eq!(form["blocks"][2]["groups"], json!(groups));

    again(panel.press(press("ask", &[], &[])).await);
    let [first, second] = asked(&*panel);
    assert!(first < second);
    assert!(holds_no_group(&shown(&*panel).to_string()));

    let right = [
        ("first", groups[first].as_str()),
        ("second", groups[second].as_str()),
    ];
    for wrong in [
        vec![],
        vec![right[0]],
        vec![("first", ""), ("second", "")],
        vec![right[0], ("second", "AAAA")],
        vec![("first", right[1].1), ("second", right[0].1)],
    ] {
        again(panel.press(press("check", &wrong, &[])).await);
        let problem = shown(&*panel)["problem"].as_str().unwrap().to_owned();
        assert!(problem.contains("isn't what the code says"));
        assert!(scene.kept().is_some());
    }

    let lower = groups[first].to_ascii_lowercase();
    let padded = format!(" {} ", groups[second]);
    let typed = [("first", lower.as_str()), ("second", padded.as_str())];
    let end = followed(panel.press(press("check", &typed, &[])).await);
    assert_eq!(shown(&*end)["title"], "DraftYak is ready");
    assert!(shown(&*end).to_string().contains("A note."));
    assert_eq!(scene.kept(), None);
    assert!(unconfirmed(&scene.keeper()).await.is_none());
}

#[tokio::test]
async fn a_panel_closed_early_comes_back_and_shows_the_same_code_on_request() {
    let scene = owned();
    let mut first = panel(&scene).await;
    closed(first.press(press("later", &[], &[])).await);
    first.closed();
    drop(first);
    // It comes back by itself at the next sign-in, whoever sees the screen then.
    let mut second = later(&scene).await;
    let form = shown(&*second);
    assert_eq!(form["title"], "Your recovery code still waits for you");
    assert!(holds_no_group(&form.to_string()));
    again(second.press(press("ask", &[], &[])).await);
    assert_eq!(shown(&*second), form);
    again(second.press(press("show", &[], &[])).await);
    assert_eq!(
        shown(&*second)["blocks"][1]["groups"],
        json!(vector_code().1)
    );

    let mut last = [0, 0];
    for _ in 0..4 {
        again(second.press(press("ask", &[], &[])).await);
        let next = asked(&*second);
        assert_ne!(next, last);
        last = next;
        again(second.press(press("show", &[], &[])).await);
        assert_eq!(shown(&*second)["title"], "Your recovery code");
    }
}

#[tokio::test]
async fn a_code_that_the_hub_never_took_is_not_shown() {
    let scene = owned();
    fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
    assert!(unconfirmed(&scene.keeper()).await.is_none());
    assert!(scene.kept().is_some());
    scene.hub_file(94);
    later(&scene).await;
    // The hub has its owner and a code from elsewhere, because no PIN ever went there from here.
    scene.keep(1, &vector_code().0);
    assert!(unconfirmed(&scene.keeper()).await.is_none());

    // It vanished or broke while the hub took the PIN.
    scene.codes.remove_record(CODES).unwrap();
    let end = shown(&*panel(&scene).await);
    assert_eq!(end["title"], "DraftYak is ready");
    assert!(end.to_string().contains("doesn't have the recovery code"));
    scene.keep(9, &[1; 20]);
    assert_eq!(shown(&*panel(&scene).await), end);
    assert_eq!(scene.kept(), None);
}

#[tokio::test]
async fn a_press_that_the_form_does_not_offer_does_nothing() {
    let scene = owned();
    let (_, groups) = vector_code();
    let mut panel = panel(&scene).await;
    let all: Vec<_> = ["first", "second"]
        .map(|name| (name, groups[0].as_str()))
        .into();
    for action in ["check", "show", "read", "set", ""] {
        again(panel.press(press(action, &all, &[])).await);
        assert_eq!(shown(&*panel)["title"], "Your recovery code");
    }
    assert!(scene.kept().is_some());
}

#[tokio::test]
async fn a_store_that_keeps_its_copy_is_told_and_tried_again() {
    let scene = owned();
    let (_, groups) = vector_code();
    let mut panel = panel(&scene).await;
    again(panel.press(press("ask", &[], &[])).await);
    let [first, second] = asked(&*panel);
    let typed = [
        ("first", groups[first].as_str()),
        ("second", groups[second].as_str()),
    ];
    scene.codes.ignore_removes(true).unwrap();
    again(panel.press(press("check", &typed, &[])).await);
    let problem = shown(&*panel)["problem"].as_str().unwrap().to_owned();
    assert!(problem.contains("STORE_WRITE_FAILED"));
    scene.codes.ignore_removes(false).unwrap();
    followed(panel.press(press("check", &typed, &[])).await);
    assert_eq!(scene.kept(), None);
}

#[tokio::test]
async fn a_locked_store_is_told_and_the_code_comes_once_it_opens() {
    let scene = owned();
    scene.codes.fail_reads(true).unwrap();
    let mut panels = [panel(&scene).await, later(&scene).await];
    for panel in &mut panels {
        for action in ["ask", "show", "read"] {
            assert!(shown(&**panel).to_string().contains("STORE_UNAVAILABLE"));
            again(panel.press(press(action, &[], &[])).await);
        }
    }
    scene.codes.fail_reads(false).unwrap();
    scene.keep(9, &[1; 20]);
    let lost = followed(panels[0].press(press("read", &[], &[])).await);
    assert_eq!(shown(&*lost)["title"], "Your recovery code is gone");
    scene.keep(2, &vector_code().0);
    for panel in &mut panels {
        again(panel.press(press("read", &[], &[])).await);
    }
    let [after_pin, later] = panels.map(|panel| shown(&*panel));
    assert_eq!(after_pin["blocks"][2]["kind"], "code");
    assert_eq!(later["title"], "Your recovery code still waits for you");
}

#[tokio::test]
async fn no_debug_output_holds_a_group_of_the_code() {
    let scene = owned();
    let form = format!("{:?}", panel(&scene).await.form());
    assert!(form.contains("Your recovery code"));
    assert!(holds_no_group(&form));
}

#[test]
fn the_question_is_always_about_two_different_groups() {
    let mut seen = [false; 8];
    for _ in 0..2000 {
        let [first, second] = question();
        assert!(first < second);
        seen[first] = true;
        seen[second] = true;
    }
    assert_eq!(seen, [true; 8]);
}
