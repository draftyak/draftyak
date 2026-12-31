use std::fs;
use std::sync::mpsc::{self, Receiver};
use std::time::UNIX_EPOCH;

use serde_json::json;

use super::*;
use crate::autostart::tests::Folder;
use crate::hub_child::wire::StartFrame;

pub(super) const WAIT: Duration = Duration::from_secs(20);
pub(super) const QUIET: Duration = Duration::from_millis(400);
const QUICK: Pace = Pace {
    look: Duration::from_millis(20),
    settle: Duration::from_millis(50),
};
pub(crate) const NODE: &str = "hub-runtime/node";
pub(super) const HUB: &str = "hub-runtime/hub/hub.mjs";
pub(super) const LIST: &str = "hub-runtime/inventory.json";

/// An installed app. Each release has longer files than the one before.
pub(crate) struct Installed(Folder);

impl Installed {
    pub(crate) fn new() -> Self {
        let installed = Self(Folder::new());
        fs::create_dir_all(installed.0.join("hub-runtime/hub")).unwrap();
        installed.put(1, [NODE, HUB, LIST, "draftyak"]);
        installed
    }

    /// Puts these files of a release in place, one after the other and with the release's time.
    pub(crate) fn put<const N: usize>(&self, release: usize, files: [&str; N]) {
        let built = UNIX_EPOCH + Duration::from_secs(1_790_000_000 + release as u64);
        for file in files {
            let bytes = match file {
                LIST => Self::list(release),
                file => file.repeat(release).into_bytes(),
            };
            let path = self.0.join("new");
            fs::write(&path, bytes).unwrap();
            let new = fs::File::options().write(true).open(&path).unwrap();
            new.set_modified(built).unwrap();
            drop(new);
            fs::rename(path, self.0.join(file)).unwrap();
        }
    }

    fn list(release: usize) -> Vec<u8> {
        let listed = [("node", NODE), ("hub/hub.mjs", HUB)]
            .map(|(path, file)| json!({ "path": path, "bytes": file.len() * release }));
        json!({ "schemaVersion": 1, "files": listed })
            .to_string()
            .into_bytes()
    }

    pub(crate) fn start(&self) -> Arc<Upgrade> {
        let files = Files {
            program: self.0.join("draftyak"),
            runtime: self.0.join("hub-runtime"),
        };
        Arc::new(Upgrade::new(files, QUICK))
    }
}

fn watched(upgrade: &Arc<Upgrade>) -> Receiver<()> {
    let (asked, restarts) = mpsc::channel();
    upgrade
        .watch(move || {
            let _ = asked.send(());
        })
        .unwrap();
    restarts
}

/// Asks for the start material and says why there was none. A hub without it gets the same answer.
fn hub_start(upgrade: &Arc<Upgrade>) -> Result<(), Option<&'static str>> {
    let material = || Ok(StartFrame::new(&[0x5a; 32], &[1; 16], None));
    let given = upgrade.guard(material).start_frame();
    let given = given.map(drop).map_err(|_| upgrade.refusal());
    assert_eq!(upgrade.check().map_err(Some), given);
    given
}

const CHANGED: Result<(), Option<&str>> = Err(Some(APP_FILES_CHANGED));

#[test]
fn an_app_goes_on_while_its_files_are_its_own() {
    let installed = Installed::new();
    let upgrade = installed.start();
    let restarts = watched(&upgrade);
    assert_eq!(hub_start(&upgrade), Ok(()));
    installed.put(1, [NODE, HUB, LIST, "draftyak"]);
    assert!(restarts.recv_timeout(QUIET).is_err());
    assert_eq!(hub_start(&upgrade), Ok(()));
}

#[test]
fn the_app_starts_again_only_once_a_new_release_is_completely_there() {
    let installed = Installed::new();
    let upgrade = installed.start();
    let restarts = watched(&upgrade);
    for half in [HUB, LIST] {
        installed.put(2, [half]);
        assert!(restarts.recv_timeout(QUIET).is_err(), "after {half}");
        assert_eq!(hub_start(&upgrade), CHANGED);
    }
    installed.put(2, [NODE, "draftyak"]);
    assert_eq!(restarts.recv_timeout(WAIT), Ok(()));
    assert_eq!(hub_start(&upgrade), CHANGED, "the new app starts its hub");
    assert_eq!(
        restarts.recv_timeout(WAIT),
        Ok(()),
        "a restart that had to wait is asked for again"
    );

    let next = installed.start();
    assert_eq!(hub_start(&next), Ok(()));
    assert!(watched(&next).recv_timeout(QUIET).is_err());
}

#[test]
fn a_release_that_changes_during_the_second_look_is_waited_for() {
    let installed = Installed::new();
    let upgrade = installed.start();
    assert!(!upgrade.is_due(|| panic!("nothing to wait for")));
    installed.put(2, [NODE, HUB, LIST, "draftyak"]);
    assert!(!upgrade.is_due(|| installed.put(3, ["draftyak"])));
    assert!(!upgrade.is_due(|| installed.put(3, [HUB])));
    installed.put(3, [NODE, LIST]);
    assert!(!upgrade.is_due(|| fs::remove_file(installed.0.join(NODE)).unwrap()));
    installed.put(3, [NODE]);
    assert!(upgrade.is_due(|| {}));
}

#[test]
fn another_time_or_length_of_the_program_is_another_release() {
    let installed = Installed::new();
    let upgrade = installed.start();
    let program = fs::File::options()
        .write(true)
        .open(installed.0.join("draftyak"))
        .unwrap();
    let time = program.metadata().unwrap().modified().unwrap();
    program.set_modified(time + WAIT).unwrap();
    assert!(upgrade.is_due(|| {}));
    program.set_modified(time).unwrap();
    assert!(!upgrade.is_due(|| {}));
    program.set_len(3).unwrap();
    program.set_modified(time).unwrap();
    assert!(upgrade.is_due(|| {}));
}

#[test]
fn files_that_are_gone_end_nothing_but_stop_new_hubs() {
    for gone in ["draftyak", LIST, HUB] {
        let installed = Installed::new();
        let upgrade = installed.start();
        let restarts = watched(&upgrade);
        fs::remove_file(installed.0.join(gone)).unwrap();
        assert!(restarts.recv_timeout(QUIET).is_err(), "without {gone}");
        assert_eq!(hub_start(&upgrade), CHANGED, "without {gone}");
        assert!(restarts.recv_timeout(QUIET).is_err(), "without {gone}");
        // The hub that couldn't start needs this too when the same release is back.
        installed.put(1, [gone]);
        assert_eq!(restarts.recv_timeout(WAIT), Ok(()));
        assert_eq!(hub_start(&upgrade), Ok(()));
        while restarts.recv_timeout(QUIET).is_ok() {}
    }
}

#[test]
fn an_app_without_an_installed_hub_is_not_watched_until_it_gets_one() {
    let installed = Installed::new();
    fs::remove_file(installed.0.join(LIST)).unwrap();
    let upgrade = installed.start();
    let restarts = watched(&upgrade);
    assert!(restarts.recv_timeout(QUIET).is_err());
    assert_eq!(hub_start(&upgrade), Ok(()));
    installed.put(1, [LIST]);
    assert_eq!(restarts.recv_timeout(WAIT), Ok(()));
    assert_eq!(hub_start(&upgrade), CHANGED, "the new app starts its hub");
}

#[test]
fn a_list_that_names_nothing_or_something_elsewhere_is_no_release() {
    let installed = Installed::new();
    let upgrade = installed.start();
    let outside = installed.0.join(HUB);
    for list in [
        json!(null),
        json!({}),
        json!({ "files": [] }),
        json!({ "files": [{ "path": "node" }] }),
        json!({ "files": [{ "path": "../draftyak", "bytes": 8 }] }),
        json!({ "files": [{ "path": "./node", "bytes": NODE.len() }] }),
        json!({ "files": [{ "path": outside, "bytes": HUB.len() }] }),
        json!({ "files": [{ "path": "hub", "bytes": 0 }] }),
    ] {
        fs::write(installed.0.join(LIST), list.to_string()).unwrap();
        assert!(!upgrade.is_due(|| {}), "{list}");
        assert_eq!(hub_start(&upgrade), CHANGED, "{list}");
    }
    fs::write(installed.0.join(LIST), &Installed::list(1)[..30]).unwrap();
    assert!(!upgrade.is_due(|| {}));
}
