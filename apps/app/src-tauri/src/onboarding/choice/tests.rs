use std::fs;

use super::{Choice, ChoiceRefusal, DRAFT, FILE, resume, select};
use crate::{autostart::tests::Folder, shell::Mode};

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
fn a_new_choice_that_the_running_app_refuses_is_not_kept() {
    let folder = Folder::new();
    let refused = |mode| select(&choice(&folder), mode, |_| Err("HUB_MODE_FIXED"));
    assert_eq!(refused(Mode::Hub), Err("HUB_MODE_FIXED"));
    assert_eq!(choice(&folder).read(), Ok(None));
    choice(&folder).save(Mode::Connect).unwrap();
    assert_eq!(refused(Mode::Connect), Err("HUB_MODE_FIXED"));
    assert_eq!(content(&folder).as_deref(), Some(CONNECT));
}

#[test]
fn the_other_choice_needs_forgetting_first() {
    let folder = Folder::new();
    let file = choice(&folder);
    file.save(Mode::Hub).unwrap();
    file.save(Mode::Hub).unwrap();
    assert_eq!(
        select(&file, Mode::Connect, never),
        Err("HUB_MODE_ALREADY_CHOSEN")
    );
    assert_eq!(content(&folder).as_deref(), Some(HUB));
    file.forget().unwrap();
    assert_eq!(file.read(), Ok(None));
    file.save(Mode::Connect).unwrap();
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
        file.save(Mode::Connect).unwrap();
    }
}

#[test]
fn a_crash_before_the_rename_leaves_no_choice_and_blocks_none() {
    let folder = Folder::new();
    for draft in ["", "{\"v\":1,", CONNECT] {
        fs::write(folder.join(DRAFT), draft).unwrap();
        assert_eq!(choice(&folder).read(), Ok(None));
    }
    choice(&folder).save(Mode::Hub).unwrap();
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
    assert_eq!(file.save(Mode::Hub), Err(ChoiceRefusal::Damaged));
    file.forget().unwrap();
    symlink(&target, folder.join(DRAFT)).unwrap();
    file.save(Mode::Connect).unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), HUB);
    let mode = fs::metadata(folder.join(FILE))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}
