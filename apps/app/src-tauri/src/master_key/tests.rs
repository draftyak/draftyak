//! Synthetic stores only. No operating-system store is opened and no hub runs.

use std::sync::atomic::{AtomicU32, Ordering};

use draftyak_transport::key_store::testing::TestStore;
use serde_json::Value;

use super::*;

const KEY: &str = "dytest-master-key";
// The hub's own code for both, so that a change there fails here.
const HUB_SESSION: &str = include_str!("../../../../hub/src/lifecycle/session.ts");
const HUB_FILES: [&str; 12] = [
    "draftyak.db",
    "draftyak.db-wal",
    "Draftyak.db-SHM",
    "draftyak.db-journal",
    "snapshots",
    "mk.recovery",
    "plugins",
    "plugin-data",
    ".backup-image-1",
    ".backup-delivery-1",
    "ext-mail.db",
    "ext-mail.db-journal",
];

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

struct Folder(PathBuf);
impl Folder {
    fn new() -> Self {
        let folder = std::env::temp_dir().join(format!(
            "DYTEST-key-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&folder).expect("create a data folder");
        // What the app and the hub keep there before there is a hub.
        fs::create_dir(folder.join("run")).unwrap();
        fs::write(folder.join("config.json"), "{}").unwrap();
        Self(folder)
    }
    fn holds(&self, name: &str) {
        fs::write(self.0.join(name), "synthetic").unwrap();
    }
    fn names(&self) -> Vec<String> {
        let entries = fs::read_dir(&self.0).unwrap();
        let mut names: Vec<_> = entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn launch(folder: &Folder, records: &TestStore) -> HubStartMaterial {
    launch_with(folder, records, Box::new(|_| Ok(None)))
}
fn launch_with(
    folder: &Folder,
    records: &TestStore,
    recovery: RecoveryForStart,
) -> HubStartMaterial {
    let (folder, records) = (folder.0.clone(), records.clone());
    HubStartMaterial::new(
        move || Some(folder.clone()),
        move || records.open_master_key(KEY),
        recovery,
        LaunchSecret::random().unwrap(),
    )
}
/// The frame of the next start, as the hub reads it.
fn sent(material: &mut HubStartMaterial) -> Result<Value, &'static str> {
    let started = material.start_frame();
    let last = material.last_refusal().code();
    assert_eq!(started.is_err(), last.is_some());
    let started = started.map_err(|_| last.unwrap())?;
    let mut bytes = Vec::new();
    started.write_to(&mut bytes).unwrap();
    Ok(serde_json::from_slice(&bytes[4..]).unwrap())
}
/// The master key and the bootstrap secret in it.
fn frame(material: &mut HubStartMaterial) -> Result<(String, String), &'static str> {
    let frame = sent(material)?;
    assert_eq!(frame.as_object().unwrap().len(), 2);
    let text = |name: &str| frame[name].as_str().unwrap().to_owned();
    Ok((text("masterKey"), text("bootstrapSecret")))
}
fn stored(records: &TestStore) -> Option<String> {
    Some(hex(&records.record(KEY).unwrap()?))
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn a_new_folder_gets_one_key_that_every_later_start_uses() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let mut material = launch(&folder, &records);
    let first = frame(&mut material).unwrap();
    assert_eq!(first.0.len(), 64);
    assert_eq!(stored(&records), Some(first.0.clone()));
    // The hub never got to write anything, so its key waits for the next start.
    assert_eq!(frame(&mut material).unwrap(), first);
    let next = frame(&mut launch(&folder, &records)).unwrap();
    assert_eq!(next.0, first.0);
    assert!(next.1 != first.1, "a launch reused the bootstrap secret");

    folder.holds("draftyak.db");
    assert_eq!(frame(&mut material).unwrap(), first);
    assert_eq!(stored(&records), Some(first.0));
}

#[test]
fn a_hub_without_its_key_is_refused_and_nothing_is_created() {
    for name in HUB_FILES {
        let (folder, records) = (Folder::new(), TestStore::new());
        folder.holds(name);
        let before = folder.names();
        let mut material = launch(&folder, &records);
        for _ in 0..2 {
            let refused = frame(&mut material);
            assert_eq!(refused, Err("HUB_MASTER_KEY_MISSING"), "{name}");
            assert_eq!(stored(&records), None);
            assert_eq!(folder.names(), before);
        }
    }
}

#[test]
fn a_folder_counts_as_a_hub_by_the_hubs_own_rule() {
    // Some versions of the hub don't make these two yet.
    let session = HUB_SESSION
        .replace("|plugin-data|", "|")
        .replace("(?:image|delivery)", "image");
    for rule in [
        r#"const DATABASE = "draftyak.db";"#,
        r"/^(?:draftyak\.db-(?:wal|shm|journal)|snapshots|mk\.recovery|plugins|\.backup-image-.+|ext-.+\.db(?:-wal|-shm|-journal)?)$/;",
        "HUB_STATE.test(name.toLowerCase())",
    ] {
        assert!(session.contains(rule), "the hub changed {rule}");
    }
    assert!(HUB_FILES.iter().all(|name| is_hub_file(name.as_ref())));
    for name in [
        "run",
        "config.json",
        "logs",
        "draftyak.db-old",
        "draftyak.dbx",
        "snapshots2",
        ".backup-image-",
        ".backup-delivery-",
        ".backup-other-1",
        "ext-.db",
        "ext-mail.db-wal-wal",
        "mail.db",
        "mk.recovery.txt",
    ] {
        assert!(!is_hub_file(name.as_ref()), "{name}");
    }
}

#[test]
fn a_store_that_fails_gives_no_key_and_gets_no_other_one() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let mut material = launch(&folder, &records);
    records.fail_reads(true).unwrap();
    assert_eq!(frame(&mut material), Err("STORE_UNAVAILABLE"));
    records.fail_reads(false).unwrap();
    records.fail_writes(true).unwrap();
    assert_eq!(frame(&mut material), Err("STORE_WRITE_FAILED"));
    records.fail_writes(false).unwrap();
    assert_eq!(stored(&records), None);

    // What it kept isn't what it was given, so that key was never used.
    records.corrupt_writes(true).unwrap();
    assert_eq!(frame(&mut material), Err("STORE_WRITE_FAILED"));
    records.corrupt_writes(false).unwrap();
    let damaged = stored(&records);
    assert!(damaged.is_some());
    for _ in 0..2 {
        assert_eq!(frame(&mut material), Err("HUB_MASTER_KEY_DAMAGED"));
        assert_eq!(stored(&records), damaged);
    }
    assert_eq!(folder.names(), ["config.json", "run"]);

    records.remove_record(KEY).unwrap();
    let key = frame(&mut material).unwrap().0;
    records.fail_reads(true).unwrap();
    assert_eq!(frame(&mut material), Err("STORE_UNAVAILABLE"));
    records.fail_reads(false).unwrap();
    assert_eq!(frame(&mut material).unwrap().0, key);

    let data = folder.0.clone();
    let mut closed = HubStartMaterial::new(
        move || Some(data.clone()),
        || Err(StoreError::Unavailable),
        Box::new(|_| unreachable!("no recovery code for a start without a key")),
        LaunchSecret::random().unwrap(),
    );
    assert_eq!(frame(&mut closed), Err("STORE_UNAVAILABLE"));
}

#[test]
fn the_recovery_code_goes_along_only_while_its_keeper_gives_one() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let mut answers = vec![
        Ok(None),
        Ok(Some(Zeroizing::new([0xa7; 20]))),
        Ok(Some(Zeroizing::new([0xa7; 20]))),
        Err("STORE_UNAVAILABLE"),
    ];
    let seen = asked.clone();
    let keeper = move |hub_there| {
        seen.lock().unwrap().push(hub_there);
        answers.pop().unwrap()
    };
    let mut material = launch_with(&folder, &records, Box::new(keeper));
    // Without its code a first start would leave a hub that nobody can recover.
    assert_eq!(sent(&mut material), Err("STORE_UNAVAILABLE"));
    let first = sent(&mut material).unwrap();
    assert_eq!(first["recoveryCode"], hex(&[0xa7; 20]));
    assert_eq!(first["masterKey"], stored(&records).unwrap());
    folder.holds("draftyak.db");
    assert_eq!(sent(&mut material).unwrap(), first);
    let (key, _) = frame(&mut material).unwrap();
    assert_eq!(first["masterKey"], key);
    assert_eq!(*asked.lock().unwrap(), [false, false, true, true]);

    // A hub that can't start at all gets no code drawn for it.
    records.remove_record(KEY).unwrap();
    assert_eq!(sent(&mut material), Err("HUB_MASTER_KEY_MISSING"));
    assert_eq!(asked.lock().unwrap().len(), 4);
}

#[test]
fn what_is_left_of_a_restore_goes_before_anything_else_is_read() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = asked.clone();
    let keeper = move |hub_there| {
        seen.lock().unwrap().push(hub_there);
        Ok(None)
    };
    let data = folder.0.clone();
    let mut settles = 0;
    let mut material = launch_with(&folder, &records, Box::new(keeper)).settling(move || {
        settles += 1;
        if settles == 1 {
            return Err("RESTORE_UNFINISHED");
        }
        // The hub that came back gets its place only now.
        fs::write(data.join("draftyak.db"), "").map_err(|_| "DYTEST_FOLDER")
    });
    assert_eq!(frame(&mut material), Err("RESTORE_UNFINISHED"));
    assert_eq!(stored(&records), None, "a key was made");
    assert_eq!(frame(&mut material), Err("HUB_MASTER_KEY_MISSING"));
    records.replace_record(KEY, &[0x52; 32]).unwrap();
    assert_eq!(frame(&mut material).unwrap().0, hex(&[0x52; 32]));
    assert_eq!(*asked.lock().unwrap(), [true]);
}

#[test]
fn a_folder_that_is_lost_or_unreadable_gets_no_key() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let mut held = vec![None, Some(folder.0.join("missing")), None];
    let store = records.clone();
    let mut material = HubStartMaterial::new(
        move || held.pop().unwrap(),
        move || store.open_master_key(KEY),
        Box::new(|_| Ok(None)),
        LaunchSecret::random().unwrap(),
    );
    assert_eq!(frame(&mut material), Err("SIDECAR_PROFILE_UNAVAILABLE"));
    assert_eq!(frame(&mut material), Err("HUB_FOLDER_UNREADABLE"));
    assert_eq!(frame(&mut material), Err("SIDECAR_PROFILE_UNAVAILABLE"));
    assert_eq!(stored(&records), None);

    // Lost while the key was made: the key stays, and the next start that has the folder uses it.
    let mut held = vec![None, Some(folder.0.clone())];
    let store = records.clone();
    let mut material = HubStartMaterial::new(
        move || held.pop().unwrap(),
        move || store.open_master_key(KEY),
        Box::new(|_| Ok(None)),
        LaunchSecret::random().unwrap(),
    );
    assert_eq!(frame(&mut material), Err("SIDECAR_PROFILE_UNAVAILABLE"));
    let key = stored(&records);
    assert!(key.is_some());
    assert_eq!(
        frame(&mut launch(&folder, &records)).unwrap().0,
        key.unwrap()
    );
}

#[test]
fn two_profiles_have_two_keys() {
    let (left, right, records) = (Folder::new(), Folder::new(), TestStore::new());
    let left = frame(&mut launch(&left, &records)).unwrap();
    let store = records.clone();
    let folder = right.0.clone();
    let mut other = HubStartMaterial::new(
        move || Some(folder.clone()),
        move || store.open_master_key("dytest-other-key"),
        Box::new(|_| Ok(None)),
        LaunchSecret::random().unwrap(),
    );
    let right = frame(&mut other).unwrap();
    assert!(left.0 != right.0 && left.1 != right.1);
    assert_eq!(stored(&records), Some(left.0));
}

#[test]
fn no_diagnostic_shows_a_key_a_secret_or_a_folder() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let mut material = launch(&folder, &records);
    let started = material.start_frame().unwrap();
    assert_eq!(format!("{started:?}"), "StartFrame(..)");
    assert_eq!(format!("{material:?}"), "HubStartMaterial([redacted])");
    assert_eq!(format!("{:?}", material.secret), "LaunchSecret([redacted])");
    folder.holds("draftyak.db");
    records.remove_record(KEY).unwrap();
    let refused = material.start_frame().unwrap_err();
    assert_eq!(format!("{refused:?}"), "StartMaterialUnavailable");
    let last = format!("{:?}", material.last_refusal());
    assert!(
        last.contains("Missing") && !last.contains("DYTEST"),
        "{last}"
    );
}
