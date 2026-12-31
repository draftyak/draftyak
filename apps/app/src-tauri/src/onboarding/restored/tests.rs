use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, atomic::AtomicBool},
    thread,
    time::{Duration, Instant},
};

use draftyak_recovery_capsule::parse_code;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::*;
use crate::{
    autostart::tests::Folder,
    bootstrap::tests::bundled_hub::{Profile, resources, status},
    hub_child::is_hub_file,
    onboarding::{
        fixture::{again, closed, followed, press, refusal, shown, standing},
        recovery::for_every_start,
        restore::tests::{Computer, OneHub},
    },
    restore::Backup,
};

const CHOSEN: &str = "271828";
/// The PIN in the backup that the hub's own fixture makes.
const BEFORE: &str = "31415926";

/// A hub that came back and answers with `script`.
async fn asks(
    script: Value,
) -> (
    Computer,
    RestoredPanel,
    crate::transport_adapter::tests::hub::Hub,
) {
    let computer = Computer::new(&Value::Null);
    computer.came_back();
    let (client, hub) = computer.scene.client(script).await;
    let host = OneHub::new(Some(client), HubStage::Ready);
    let tools = computer.tools(host, &Arc::new(Mutex::new(Vec::new())));
    (computer, RestoredPanel::new(tools, None), hub)
}

async fn confirm(panel: &mut RestoredPanel, pin: &str) -> Next {
    panel.press(press(CONFIRM, &[("pin", pin)], &[])).await
}

fn problem(panel: &RestoredPanel) -> String {
    let form = shown(panel);
    form["problem"].as_str().unwrap_or_default().to_owned()
}

#[tokio::test]
async fn the_chosen_pin_ends_the_restore() {
    let (computer, mut panel, hub) = asks(json!([
        refusal(403, "PIN_INVALID"),
        standing(true),
        standing(true)
    ]))
    .await;
    computer.scene.keep(1, &[0x5a; 20]);
    assert_eq!(shown(&panel)["blocks"][1]["kind"], "secret");
    for short in ["", "27182", "27182a"] {
        again(confirm(&mut panel, short).await);
        assert_eq!(problem(&panel), LENGTH);
    }
    again(confirm(&mut panel, "314159").await);
    assert_eq!(problem(&panel), WRONG);
    assert!(computer.restores.waits_for_pin());
    let done = followed(confirm(&mut panel, CHOSEN).await);
    assert_eq!(shown(&*done)["title"], "DraftYak is ready");
    assert_eq!(hub.stop().requests, 3);
    assert!(!computer.restores.waits_for_pin());
    assert_eq!(computer.scene.kept(), None);
}

#[tokio::test]
async fn an_answer_that_got_lost_is_settled_by_the_hubs_own_word() {
    let gone = json!({ "drop": true });
    let (computer, mut panel, hub) =
        asks(json!([gone, gone, refusal(409, "STALE"), standing(true)])).await;
    again(confirm(&mut panel, CHOSEN).await);
    assert_eq!(problem(&panel), NO_ANSWER);
    assert!(computer.restores.waits_for_pin());
    let done = followed(confirm(&mut panel, CHOSEN).await);
    assert_eq!(shown(&*done)["title"], "DraftYak is ready");
    assert_eq!(hub.stop().requests, 4);
}

#[tokio::test]
async fn another_device_may_have_been_faster() {
    let script = json!([refusal(409, "STALE"), standing(false)]);
    let (computer, mut panel, hub) = asks(script).await;
    again(confirm(&mut panel, CHOSEN).await);
    assert_eq!(problem(&panel), OWNED);
    assert!(computer.restores.waits_for_pin());
    assert_eq!(hub.stop().requests, 2);
    again(confirm(&mut panel, CHOSEN).await);
    assert!(problem(&panel).contains("doesn't answer"));
    closed(panel.press(press(LATER, &[], &[])).await);
}

#[tokio::test]
async fn the_mark_stays_until_an_earlier_code_is_gone() {
    let (computer, mut panel, hub) = asks(json!([standing(true), standing(true)])).await;
    computer.scene.keep(1, &[0x5a; 20]);
    computer.scene.codes.fail_writes(true).unwrap();
    drop(followed(confirm(&mut panel, CHOSEN).await));
    computer.scene.codes.fail_writes(false).unwrap();
    assert_eq!(hub.stop().requests, 2);
    assert!(computer.scene.kept().is_some());
    assert!(computer.restores.waits_for_pin());
}

#[test]
fn a_hub_that_came_back_starts_without_the_code_of_an_earlier_one() {
    let computer = Computer::new(&Value::Null);
    computer.scene.keep(1, &[0x5a; 20]);
    let mut code = for_every_start(computer.scene.keeper(), computer.restores.clone());
    computer.came_back();
    assert!(code(true).unwrap().is_none());
    // Once it has its PIN, it is a hub like any other.
    computer.restores.has_pin();
    assert_eq!(*code(true).unwrap().unwrap(), [0x5a; 20]);
}

/// The staged hub's own Node.js.
fn node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    resources().join("hub-runtime").join(name)
}

/// A backup that the hub's own code makes, and its recovery code.
fn real_backup(outside: &Folder) -> (Backup, Zeroizing<[u8; 20]>) {
    let file = outside.join("DYTEST b\u{fc}ro.dyb");
    let maker = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../hub/test/recovery/fixtures/small-backup.ts");
    let made = Command::new(node()).arg(maker).arg(&file).output().unwrap();
    assert!(made.status.success(), "{made:?}");
    let code = parse_code(str::from_utf8(&made.stdout).unwrap()).unwrap();
    (Backup::open(file).unwrap(), code)
}

/// From the file to the PIN with the real hub, which `scripts/stage-hub.ts` puts beside a debug
/// build.
#[tokio::test]
#[ignore = "needs the staged hub and the workspace's packages"]
async fn the_bundled_hub_comes_back_from_a_real_backup() {
    let (profile, outside) = (Profile::new(), Folder::new());
    let (backup, code) = real_backup(&outside);

    let restore = profile.restores.begin().unwrap();
    let wanted = AtomicBool::new(false);
    let back = restore.bring_back(&backup, &code, CHOSEN, &wanted);
    assert_eq!(back, Ok(()));
    let app = profile.launch().await;
    let running = profile.start(&app);
    let hub = running.ready();
    app.ready(hub).await.unwrap();
    assert!(!status(&app, hub).await.confirmed);
    assert_eq!(give_pin(&app.client, BEFORE).await, Err(WRONG.to_owned()));
    assert_eq!(give_pin(&app.client, CHOSEN).await, Ok(()));
    assert!(profile.restores.waits_for_pin());
    profile.restores.has_pin();
    drop(restore);
    running.quit();

    // The next start needs neither the file nor the code.
    drop(outside);
    let app = profile.launch().await;
    let running = profile.start(&app);
    let again = running.ready();
    assert_eq!(again.hid, hub.hid);
    app.ready(again).await.unwrap();
    assert!(status(&app, again).await.confirmed);
    assert!(!profile.restores.waits_for_pin());
    running.quit();
}

/// The hub's files are gone, as with a removed folder. The credential store keeps what it has.
fn lose_hub(data: &Path) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let entries = fs::read_dir(data).unwrap().map(Result::unwrap);
        let hub: Vec<_> = entries
            .filter(|entry| is_hub_file(&entry.file_name()))
            .map(|entry| entry.path())
            .collect();
        if hub.is_empty() {
            return;
        }
        assert!(Instant::now() < deadline, "files of the hub stay");
        for path in hub {
            let _ = fs::remove_file(&path).or_else(|_| fs::remove_dir_all(&path));
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// A computer that lost the hub's folder still has its keys for that hub.
#[tokio::test]
#[ignore = "needs the staged hub and the workspace's packages"]
async fn the_bundled_hub_takes_its_pin_again_from_a_computer_that_ran_it_before() {
    let (profile, outside) = (Profile::new(), Folder::new());
    let (backup, code) = real_backup(&outside);
    for _ in 0..2 {
        let restore = profile.restores.begin().unwrap();
        let wanted = AtomicBool::new(false);
        let back = restore.bring_back(&backup, &code, CHOSEN, &wanted);
        assert_eq!(back, Ok(()));
        let app = profile.launch().await;
        let running = profile.start(&app);
        let hub = running.ready();
        app.ready(hub).await.unwrap();
        assert!(!status(&app, hub).await.confirmed);
        assert_eq!(give_pin(&app.client, CHOSEN).await, Ok(()));
        profile.restores.has_pin();
        drop(restore);
        running.quit();
        lose_hub(&profile.data());
    }
}
