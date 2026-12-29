use std::{
    fs, thread,
    time::{Duration, Instant},
};

use draftyak_transport::key_store::testing::TestStore;

use super::{Choice, ChoiceRefusal, DRAFT, FILE, resume, select};
use crate::{
    autostart::tests::Folder,
    device_store::DeviceStore,
    hub_host::{HubHost, HubPhase, Parts, Preparation},
    shell::Mode,
    sidecar::{Policy, StartMaterialUnavailable},
};

const HUB: &str = "{\"v\":1,\"mode\":\"hub\"}\n";
const CONNECT: &str = "{\"v\":1,\"mode\":\"connect\"}\n";

fn choice(folder: &Folder) -> Choice {
    Choice::in_folder(&folder.join(""))
}
fn content(folder: &Folder) -> Option<String> {
    fs::read_to_string(folder.join(FILE)).ok()
}
fn never(_: Mode) -> Result<(), &'static str> {
    panic!("nothing may start")
}
fn keep(file: &Choice, mode: Mode) {
    select(file, mode, |_| Ok(())).unwrap();
}

#[test]
fn a_saved_choice_starts_again_by_itself() {
    for (mode, line) in [(Mode::Hub, HUB), (Mode::Connect, CONNECT)] {
        let folder = Folder::new();
        assert_eq!(resume(&choice(&folder), never), Ok(None));
        let mut started = Vec::new();
        select(&choice(&folder), mode, |mode| {
            started.push(mode);
            Ok(())
        })
        .unwrap();
        assert_eq!(content(&folder).as_deref(), Some(line));
        assert!(!folder.join(DRAFT).exists());
        let resumed = resume(&choice(&folder), |mode| {
            started.push(mode);
            Ok(())
        });
        assert_eq!(resumed, Ok(Some(mode)));
        assert_eq!(started, [mode, mode]);
    }
}

#[test]
fn without_a_choice_only_an_unfinished_forgetting_opens_the_keys() {
    let folder = Folder::new();
    fs::write(folder.join("hub-forget-unfinished"), "").unwrap();
    let mut started = Vec::new();
    let mut start = |mode| {
        started.push(mode);
        Ok(())
    };
    assert_eq!(resume(&choice(&folder), &mut start), Ok(None));
    assert_eq!(content(&folder), None);
    select(&choice(&folder), Mode::Hub, |_| Ok(())).unwrap();
    assert_eq!(resume(&choice(&folder), &mut start), Ok(Some(Mode::Hub)));
    assert_eq!(started, [Mode::Connect, Mode::Hub]);
}

#[test]
fn a_start_that_fails_keeps_the_choice() {
    let folder = Folder::new();
    let refused = select(&choice(&folder), Mode::Hub, |_| Err("DYTEST_START"));
    assert_eq!(refused, Err("DYTEST_START"));
    assert_eq!(choice(&folder).read(), Ok(Some(Mode::Hub)));
    let refused = resume(&choice(&folder), |_| Err("DYTEST_START"));
    assert_eq!(refused, Err("DYTEST_START"));
    assert_eq!(content(&folder).as_deref(), Some(HUB));
}

#[test]
fn only_the_host_knows_whether_the_choice_can_still_change() {
    let folder = Folder::new();
    let file = choice(&folder);
    let fixed = |mode| select(&file, mode, |_| Err("HUB_MODE_FIXED"));
    assert_eq!(fixed(Mode::Hub), Err("HUB_MODE_FIXED"));
    assert_eq!(file.read(), Ok(None));

    keep(&file, Mode::Connect);
    assert_eq!(fixed(Mode::Connect), Err("HUB_MODE_FIXED"));
    for refusal in ["HUB_MODE_FIXED", "HUB_ENDING"] {
        assert_eq!(select(&file, Mode::Hub, |_| Err(refusal)), Err(refusal));
        assert_eq!(content(&folder).as_deref(), Some(CONNECT));
        assert!(!folder.join(DRAFT).exists());
    }
    keep(&file, Mode::Hub);
    assert_eq!(content(&folder).as_deref(), Some(HUB));
    assert!(!folder.join(DRAFT).exists());
    file.forget().unwrap();
    assert_eq!(file.read(), Ok(None));
}

/// A host that never gets a hub to run.
fn idle_host(records: &TestStore) -> HubHost {
    let records = records.clone();
    let parts = Parts {
        store: Box::new(move || records.open("dytest-choice").map(DeviceStore::from)),
        launch: Box::new(|| Err("DYTEST_NO_HUB")),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: Duration::from_secs(3600),
    };
    let on_ready = Box::new(|_, _| -> Preparation { Box::pin(async { Ok(()) }) });
    HubHost::new(parts, Box::new(|| Err(StartMaterialUnavailable)), on_ready).unwrap()
}
fn wait_until(host: &HubHost, met: impl Fn(&HubHost) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !met(host) {
        assert!(Instant::now() < deadline, "{:?}", host.state());
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_choice_that_led_to_nothing_can_be_taken_back_both_ways() {
    let folder = Folder::new();
    let file = choice(&folder);
    let host = idle_host(&TestStore::new());
    let take = |mode| select(&file, mode, |mode| host.start(mode));
    take(Mode::Connect).unwrap();
    wait_until(&host, |host| host.client().is_some());
    take(Mode::Hub).unwrap();
    assert_eq!(content(&folder).as_deref(), Some(HUB));
    let failed = |host: &HubHost| host.state().hub == HubPhase::Failed("DYTEST_NO_HUB".into());
    wait_until(&host, failed);
    take(Mode::Connect).unwrap();
    assert_eq!(content(&folder).as_deref(), Some(CONNECT));
    assert_eq!(host.state().mode, Some(Mode::Connect));
}

// Only Windows keeps a file in its place while another program has it open.
#[cfg(windows)]
#[test]
fn a_file_that_another_program_has_open_takes_another_choice_once_it_is_closed() {
    use std::os::windows::fs::OpenOptionsExt;

    let folder = Folder::new();
    let file = choice(&folder);
    keep(&file, Mode::Connect);
    let open = || {
        let mut shared = fs::OpenOptions::new();
        shared
            .read(true)
            .share_mode(1)
            .open(folder.join(FILE))
            .unwrap()
    };
    let held = open();
    let closing = thread::spawn(move || {
        thread::sleep(Duration::from_millis(200));
        drop(held);
    });
    keep(&file, Mode::Hub);
    closing.join().unwrap();
    assert_eq!(content(&folder).as_deref(), Some(HUB));

    let held = open();
    let refused = select(&file, Mode::Connect, |_| Ok(()));
    assert_eq!(refused, Err("HUB_MODE_UNAVAILABLE"));
    assert_eq!(content(&folder).as_deref(), Some(HUB));
    assert!(!folder.join(DRAFT).exists());
    drop(held);
    keep(&file, Mode::Connect);
    assert_eq!(content(&folder).as_deref(), Some(CONNECT));
}

#[test]
fn a_damaged_or_newer_file_starts_nothing_and_is_never_overwritten() {
    let long = format!("{HUB}{}", " ".repeat(300));
    for (stored, refusal) in [
        ("", ChoiceRefusal::Damaged),
        ("{}", ChoiceRefusal::Damaged),
        ("{\"v\":1,\"mode\":\"hub\"}", ChoiceRefusal::Damaged),
        ("{\"mode\":\"hub\",\"v\":1}\n", ChoiceRefusal::Damaged),
        ("{\"v\":1,\"mode\":\"Hub\"}\n", ChoiceRefusal::Damaged),
        (
            "{\"v\":1,\"mode\":\"hub\",\"mode\":\"connect\"}\n",
            ChoiceRefusal::Damaged,
        ),
        ("{\"v\":0,\"mode\":\"hub\"}\n", ChoiceRefusal::Damaged),
        ("[2]\n", ChoiceRefusal::Damaged),
        ("{\"v\":2,\"mode\":\"hub\"}\n", ChoiceRefusal::Newer),
        ("{\"v\":7,\"hubs\":[]}\n", ChoiceRefusal::Newer),
        (long.as_str(), ChoiceRefusal::Damaged),
    ] {
        let folder = Folder::new();
        fs::write(folder.join(FILE), stored).unwrap();
        let file = choice(&folder);
        assert_eq!(resume(&file, never), Err(refusal.code()), "{stored}");
        for mode in [Mode::Hub, Mode::Connect] {
            assert_eq!(select(&file, mode, never), Err(refusal.code()), "{stored}");
        }
        assert_eq!(content(&folder).as_deref(), Some(stored));
        file.forget().unwrap();
        keep(&file, Mode::Connect);
    }
}

#[test]
fn a_crash_before_the_rename_leaves_no_choice_and_blocks_none() {
    let folder = Folder::new();
    for draft in ["", "{\"v\":1,", CONNECT] {
        fs::write(folder.join(DRAFT), draft).unwrap();
        assert_eq!(choice(&folder).read(), Ok(None));
    }
    keep(&choice(&folder), Mode::Hub);
    assert_eq!(content(&folder).as_deref(), Some(HUB));
    assert!(!folder.join(DRAFT).exists());
}

#[test]
fn a_folder_that_takes_no_file_refuses_and_starts_nothing() {
    let folder = Folder::new();
    let missing = Choice::in_folder(&folder.join("missing"));
    assert_eq!(
        select(&missing, Mode::Hub, never),
        Err("HUB_MODE_UNAVAILABLE")
    );
    // A folder in the draft's place can't be removed as a file.
    fs::create_dir(folder.join(DRAFT)).unwrap();
    assert_eq!(
        select(&choice(&folder), Mode::Hub, never),
        Err("HUB_MODE_UNAVAILABLE")
    );
    assert_eq!(choice(&folder).read(), Ok(None));
}

#[test]
fn a_folder_in_the_files_place_is_damaged() {
    let folder = Folder::new();
    fs::create_dir(folder.join(FILE)).unwrap();
    assert_eq!(choice(&folder).read(), Err(ChoiceRefusal::Damaged));
}

#[cfg(unix)]
#[test]
fn a_link_is_never_followed_and_the_file_is_the_owners_alone() {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let folder = Folder::new();
    let target = folder.join("elsewhere");
    fs::write(&target, HUB).unwrap();
    symlink(&target, folder.join(FILE)).unwrap();
    let file = choice(&folder);
    assert_eq!(file.read(), Err(ChoiceRefusal::Damaged));
    assert_eq!(select(&file, Mode::Hub, never), Err("HUB_MODE_DAMAGED"));
    file.forget().unwrap();
    symlink(&target, folder.join(DRAFT)).unwrap();
    keep(&file, Mode::Connect);
    assert_eq!(fs::read_to_string(&target).unwrap(), HUB);
    let mode = fs::metadata(folder.join(FILE))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}
