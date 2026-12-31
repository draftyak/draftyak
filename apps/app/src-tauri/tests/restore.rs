//! Restores against real Node processes that stand in for the hub, with a credential store that is
//! only a value in this process.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use draftyak_desktop::{
    hub_child::HubLaunch,
    restore::{
        Backup, Keys, Launch, Parts, RESTORE_RUNNING, RESTORE_UNFINISHED, Refusal, Restores,
    },
    sidecar::Policy,
    upgrade::APP_FILES_CHANGED,
};
use draftyak_recovery_capsule::parse_code;
use serde_json::{Value, json};
use zeroize::Zeroizing;

/// The header of a backup, its code and its key, as the hub's own tests have them.
const VECTOR: &str = include_str!("../../../hub/test/recovery/fixtures/recovery-capsule-v1.json");
const PIN: &str = "052931";
const SECRET: [u8; 16] = [0x3c; 16];
const PATIENCE: Duration = Duration::from_secs(60);
/// What the app keeps in the profile's folder.
const APP_FILES: [&str; 2] = ["hub-mode.json", "native-profile.lock"];

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

fn vector(name: &str) -> String {
    let vector: Value = serde_json::from_str(VECTOR).expect("not JSON");
    vector[name].as_str().expect("a text is missing").to_owned()
}

fn bytes(hex: &str) -> Vec<u8> {
    let pairs = hex.as_bytes().chunks(2);
    pairs
        .map(|pair| {
            let pair = str::from_utf8(pair).expect("not ASCII");
            u8::from_str_radix(pair, 16).expect("not hexadecimal")
        })
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn code() -> [u8; 20] {
    bytes(&vector("codeHex")).try_into().expect("20 bytes")
}

fn backup_bytes() -> Vec<u8> {
    let mut bytes = bytes(&vector("backupHeaderHex"));
    bytes.resize(bytes.len() + 4096, 0x2e);
    bytes
}

fn node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    env::split_paths(&env::var_os("PATH").expect("a search path"))
        .map(|folder| folder.join(name))
        .find(|file| file.is_file())
        .expect("Node.js on the search path")
}

/// The one key that the profile has.
#[derive(Clone, Default)]
struct Store {
    key: Arc<Mutex<Option<[u8; 32]>>>,
    takes_none: Arc<AtomicBool>,
    /// Lets no key go any more after this many times.
    lets_go: Arc<Mutex<Option<u32>>>,
    /// Holds this computer's keys for a hub that ran here before.
    paired: Arc<AtomicBool>,
    keeps_pairing: Arc<AtomicBool>,
}

impl Keys for Store {
    fn keep(&self, key: &[u8; 32]) -> Result<(), &'static str> {
        if self.takes_none.load(Ordering::SeqCst) {
            return Err("STORE_WRITE_FAILED");
        }
        *self.key.lock().unwrap() = Some(*key);
        Ok(())
    }
    fn forget(&self) -> Result<(), &'static str> {
        if let Some(left) = &mut *self.lets_go.lock().unwrap() {
            *left = left.checked_sub(1).ok_or("STORE_UNAVAILABLE")?;
        }
        *self.key.lock().unwrap() = None;
        Ok(())
    }
}

fn restores(profile: &Path, store: &Store, launch: Launch) -> Arc<Restores> {
    let (folder, store, own) = (profile.to_owned(), store.clone(), store.clone());
    Arc::new(Restores::new(Parts {
        folder: Box::new(move || Some(folder.clone())),
        keys: Box::new(move || Ok(Box::new(store.clone()))),
        unpair: Box::new(move || {
            if own.keeps_pairing.load(Ordering::SeqCst) {
                return Err("STORE_UNAVAILABLE");
            }
            own.paired.store(false, Ordering::SeqCst);
            Ok(())
        }),
        launch,
        secret: Box::new(|| Ok(Zeroizing::new(SECRET))),
        policy: Policy::default(),
    }))
}

struct Scene {
    /// Holds the backup, the hub's stand-in and its plan.
    outside: PathBuf,
    profile: PathBuf,
    store: Store,
    restores: Arc<Restores>,
}

impl Scene {
    fn new(plan: Value) -> Self {
        let number = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let outside =
            env::temp_dir().join(format!("DYTEST-restore-{}-{number}", std::process::id()));
        let profile = outside.join("profile");
        fs::create_dir_all(&profile).expect("create a profile");
        for name in APP_FILES {
            fs::write(profile.join(name), "").expect("write a file of the app");
        }
        let hub = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/restore/hub.mjs");
        fs::copy(hub, outside.join("hub.mjs")).expect("copy the hub's stand-in");
        fs::write(outside.join("plan.json"), plan.to_string()).expect("write the plan");
        fs::write(outside.join("b.dyb"), backup_bytes()).expect("write the backup");
        let (store, entry) = (Store::default(), outside.join("hub.mjs"));
        let launch: Launch = Box::new(move |data| {
            HubLaunch::new(&node(), &entry, data, env::vars_os()).map_err(|_| "DYTEST_LAUNCH")
        });
        Self {
            restores: restores(&profile, &store, launch),
            outside,
            profile,
            store,
        }
    }

    fn backup(&self) -> Result<Backup, Refusal> {
        Backup::open(self.outside.join("b.dyb"))
    }

    fn bring_back(&self) -> Result<(), Refusal> {
        self.bring_back_with(&code(), &AtomicBool::new(false))
    }

    fn bring_back_with(&self, code: &[u8; 20], stop: &AtomicBool) -> Result<(), Refusal> {
        let restore = self.restores.begin().expect("another restore runs");
        restore.bring_back(&self.backup()?, code, PIN, stop)
    }

    fn key(&self) -> Option<[u8; 32]> {
        *self.store.key.lock().unwrap()
    }

    fn names(&self, below: &str) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(self.profile.join(below))
            .expect("read a folder")
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// What the hub's stand-in was started with, if it was.
    fn started(&self) -> Option<Value> {
        let note = fs::read_to_string(self.outside.join("started.json")).ok()?;
        Some(serde_json::from_str(&note).expect("the note of the start"))
    }

    fn is_as_before(&self) {
        assert_eq!(self.names(""), APP_FILES, "something is left");
        assert_eq!(self.key(), None, "a key is left");
        assert!(!self.restores.is_running() && !self.restores.waits_for_pin());
        assert_eq!(self.restores.has_room(), Ok(true));
    }
}

impl Drop for Scene {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.outside);
    }
}

#[test]
fn a_backup_becomes_the_profiles_hub() {
    let scene = Scene::new(json!({ "does": "restore" }));
    assert_eq!(scene.bring_back(), Ok(()));
    assert_eq!(
        scene.key().map(|key| hex(&key)),
        Some(vector("masterKeyHex"))
    );

    let started = scene.started().expect("no hub ran");
    let file = scene.outside.join("b.dyb");
    let start = json!({
        "masterKey": vector("masterKeyHex"),
        "bootstrapSecret": hex(&SECRET),
        "recoveryCode": vector("codeHex"),
        "pin": PIN,
        "backupFile": hex(file.to_str().unwrap().as_bytes()),
    });
    assert_eq!(started["start"], start);
    assert_eq!(started["found"], json!([]), "the hub needs an empty folder");
    assert_eq!(started["arguments"], json!([]));

    // The hub isn't in its place before the next start asks for that.
    let whole = ["draftyak.db", "mk.recovery", "plugins", "run"];
    assert_eq!(scene.names("restored-hub"), whole);
    assert_eq!(scene.restores.has_room(), Ok(false));
    for _ in 0..2 {
        assert_eq!(scene.restores.settle(), Ok(()));
        let there = [
            "draftyak.db",
            "hub-mode.json",
            "mk.recovery",
            "native-profile.lock",
            "plugins",
            "restored-hub",
        ];
        assert_eq!(scene.names(""), there);
        assert_eq!(scene.names("restored-hub"), Vec::<String>::new());
        assert!(scene.restores.waits_for_pin());
    }
    assert_eq!(scene.names("plugins"), ["a"]);
    let store = fs::read_to_string(scene.profile.join("draftyak.db"));
    assert_eq!(store.expect("no store"), "DYTEST whole");
    assert!(scene.key().is_some());

    scene.restores.has_pin();
    assert!(!scene.restores.waits_for_pin());
    assert_eq!(scene.restores.has_room(), Ok(false));
}

#[test]
fn each_refusal_of_the_hub_has_its_own_words_and_leaves_nothing() {
    for (code, refusal, words) in [
        ("RESTORE_BACKUP_REFUSED", Refusal::Damaged, "is damaged"),
        ("RESTORE_BACKUP_NEWER", Refusal::Newer, "A newer DraftYak"),
        (
            "RESTORE_FOLDER_NOT_EMPTY",
            Refusal::NotEmpty,
            "has a hub already",
        ),
        ("RESTORE_NO_SPACE", Refusal::NoSpace, "enough free space"),
        (
            "RESTORE_FAILED",
            Refusal::Failed("RESTORE_FAILED".into()),
            "(RESTORE_FAILED)",
        ),
        (
            "DATA_DIR_SYNCED",
            Refusal::Failed("DATA_DIR_SYNCED".into()),
            "(DATA_DIR_SYNCED)",
        ),
    ] {
        let scene = Scene::new(json!({ "does": "refuse", "code": code }));
        let refused = scene.bring_back().expect_err(code);
        assert_eq!(refused, refusal);
        assert!(refused.to_string().contains(words), "{refused}");
        assert!(scene.started().is_some(), "no hub ran");
        scene.is_as_before();
    }
}

#[test]
fn a_hub_that_just_ends_leaves_nothing() {
    let scene = Scene::new(json!({ "does": "end" }));
    let failed = Refusal::Failed("RESTORE_FAILED".into());
    assert_eq!(scene.bring_back(), Err(failed));
    scene.is_as_before();
}

#[test]
fn a_restore_that_is_called_off_leaves_nothing() {
    let scene = Scene::new(json!({ "does": "wait" }));
    let stop = Arc::new(AtomicBool::new(false));
    let (sets, waits) = (stop.clone(), scene.outside.join("waits"));
    let owner = thread::spawn(move || {
        let by = Instant::now() + PATIENCE;
        while !waits.exists() {
            assert!(Instant::now() < by, "the hub never got that far");
            thread::sleep(Duration::from_millis(20));
        }
        sets.store(true, Ordering::SeqCst);
    });
    assert_eq!(scene.bring_back_with(&code(), &stop), Err(Refusal::Stopped));
    owner.join().expect("the owner's part");
    scene.is_as_before();

    // Called off before anything began.
    fs::remove_file(scene.outside.join("started.json")).unwrap();
    assert_eq!(scene.bring_back_with(&code(), &stop), Err(Refusal::Stopped));
    assert_eq!(scene.started(), None);
    scene.is_as_before();
}

#[test]
fn files_that_are_being_replaced_make_no_hub_and_cost_no_key() {
    let mut scene = Scene::new(json!({ "does": "restore" }));
    // A hub whose folder its owner moved away needs this one.
    *scene.store.key.lock().unwrap() = Some([0x52; 32]);
    let launch: Launch = Box::new(|_| Err(APP_FILES_CHANGED));
    scene.restores = restores(&scene.profile, &scene.store, launch);
    assert_eq!(scene.bring_back(), Err(Refusal::FilesChanged));
    assert_eq!(scene.started(), None);
    assert_eq!(scene.key(), Some([0x52; 32]));
    assert_eq!(scene.names(""), APP_FILES);
}

#[test]
fn a_computer_that_ran_a_hub_before_pairs_anew_with_the_one_that_came_back() {
    let scene = Scene::new(json!({ "does": "restore" }));
    scene.store.paired.store(true, Ordering::SeqCst);
    // Old keys that stay would keep the hub from ever taking its PIN here.
    scene.store.keeps_pairing.store(true, Ordering::SeqCst);
    let refused = Err(Refusal::KeyStore("STORE_UNAVAILABLE"));
    assert_eq!(scene.bring_back(), refused);
    scene.is_as_before();
    scene.store.keeps_pairing.store(false, Ordering::SeqCst);
    assert_eq!(scene.bring_back(), Ok(()));
    assert!(!scene.store.paired.load(Ordering::SeqCst));
}

#[test]
fn another_code_starts_no_hub() {
    let scene = Scene::new(json!({ "does": "restore" }));
    let mut other = code();
    other[7] ^= 1;
    let refused = scene.bring_back_with(&other, &AtomicBool::new(false));
    assert_eq!(refused, Err(Refusal::WrongCode));
    assert_eq!(scene.started(), None);
    scene.is_as_before();
}

#[test]
fn a_store_that_takes_no_key_starts_no_hub() {
    let scene = Scene::new(json!({ "does": "restore" }));
    // It is locked: what isn't there can be forgotten, but nothing new gets in.
    scene.store.takes_none.store(true, Ordering::SeqCst);
    let refused = Err(Refusal::KeyStore("STORE_WRITE_FAILED"));
    assert_eq!(scene.bring_back(), refused);
    scene.is_as_before();
    // It doesn't answer at all.
    *scene.store.lets_go.lock().unwrap() = Some(0);
    let refused = Err(Refusal::KeyStore("STORE_UNAVAILABLE"));
    assert_eq!(scene.bring_back(), refused);
    scene.is_as_before();
    // It stops answering in between. Nobody can tell then whether it has a key of this restore, so
    // no hub starts before that is known.
    *scene.store.lets_go.lock().unwrap() = Some(1);
    let refused = Err(Refusal::Leftover("STORE_UNAVAILABLE"));
    assert_eq!(scene.bring_back(), refused);
    assert_eq!(scene.restores.settle(), Err("STORE_UNAVAILABLE"));
    *scene.store.lets_go.lock().unwrap() = None;
    assert_eq!(scene.restores.settle(), Ok(()));
    scene.is_as_before();
    assert_eq!(scene.started(), None);
}

#[test]
fn a_profile_with_a_hub_keeps_it_and_its_key() {
    for name in ["draftyak.db", "mk.recovery", "restored-hub"] {
        let scene = Scene::new(json!({ "does": "restore" }));
        *scene.store.key.lock().unwrap() = Some([0x11; 32]);
        fs::write(scene.profile.join("draftyak.db-wal"), "").unwrap();
        fs::write(scene.profile.join("a"), "").unwrap();
        fs::rename(scene.profile.join("a"), scene.profile.join(name)).unwrap();
        if name == "restored-hub" {
            fs::remove_file(scene.profile.join(name)).unwrap();
            fs::create_dir(scene.profile.join(name)).unwrap();
        }
        let before = scene.names("");
        assert_eq!(scene.restores.has_room(), Ok(false));
        assert_eq!(scene.bring_back(), Err(Refusal::NotEmpty), "{name}");
        assert_eq!((scene.names(""), scene.key()), (before, Some([0x11; 32])));
        assert_eq!(scene.started(), None);
    }
}

#[test]
fn no_hub_starts_while_one_comes_back() {
    let scene = Scene::new(json!({ "does": "restore" }));
    let restore = scene.restores.begin().expect("the first one");
    assert!(scene.restores.begin().is_none(), "two at once");
    assert_eq!(scene.restores.settle(), Err(RESTORE_RUNNING));
    let stop = AtomicBool::new(false);
    let made = restore.bring_back(&scene.backup().unwrap(), &code(), PIN, &stop);
    assert_eq!(made, Ok(()));
    // It may start now, and the restore still has its PIN to give.
    assert!(scene.restores.is_running());
    assert_eq!(scene.restores.settle(), Ok(()));
    drop(restore);
    assert!(!scene.restores.is_running());
}

#[test]
fn what_a_crash_left_goes_before_the_next_start() {
    let scene = Scene::new(json!({ "does": "restore" }));
    let half = scene.profile.join("restoring-hub").join("run");
    fs::create_dir_all(&half).unwrap();
    fs::write(half.join("hub.lock"), "").unwrap();
    *scene.store.key.lock().unwrap() = Some([0x22; 32]);
    assert_eq!(scene.restores.settle(), Ok(()));
    scene.is_as_before();

    // A mark without a hub says nothing.
    fs::create_dir(scene.profile.join("restored-hub")).unwrap();
    assert_eq!(scene.restores.settle(), Ok(()));
    scene.is_as_before();

    // A hub that came in the meantime has this key now.
    fs::create_dir_all(&half).unwrap();
    fs::write(scene.profile.join("draftyak.db"), "").unwrap();
    *scene.store.key.lock().unwrap() = Some([0x22; 32]);
    assert_eq!(scene.restores.settle(), Ok(()));
    assert!(!scene.profile.join("restoring-hub").exists());
    assert_eq!(scene.key(), Some([0x22; 32]));
}

#[test]
fn a_crash_while_the_files_move_up_loses_none_of_them() {
    let scene = Scene::new(json!({ "does": "restore" }));
    assert_eq!(scene.bring_back(), Ok(()));
    let finished = scene.profile.join("restored-hub");
    fs::rename(
        finished.join("mk.recovery"),
        scene.profile.join("mk.recovery"),
    )
    .unwrap();
    assert_eq!(scene.restores.settle(), Ok(()));
    assert!(scene.profile.join("draftyak.db").exists());
    assert!(scene.restores.waits_for_pin());

    // What has the place of another file is never overwritten.
    fs::write(finished.join("draftyak.db"), "another").unwrap();
    assert_eq!(scene.restores.settle(), Err(RESTORE_UNFINISHED));
    let store = fs::read_to_string(scene.profile.join("draftyak.db")).unwrap();
    assert_eq!(store, "DYTEST whole");
}

#[test]
fn a_file_that_can_be_no_backup_is_refused_at_once() {
    let scene = Scene::new(json!({ "does": "restore" }));
    let whole = backup_bytes();
    let mut later = whole.clone();
    later[4] = 2;
    let mut other = whole.clone();
    other[0] = b'P';
    for (content, refusal) in [
        (&whole[..], None),
        (b"", Some(Refusal::NotABackup)),
        (&whole[..207], Some(Refusal::NotABackup)),
        (&other, Some(Refusal::NotABackup)),
        (&later, Some(Refusal::Newer)),
        (&later[..5], Some(Refusal::Newer)),
        (&whole[..208], Some(Refusal::NotWhole)),
        (&whole[..whole.len() - 1], Some(Refusal::NotWhole)),
        (&[&whole[..], b"1"].concat(), Some(Refusal::NotWhole)),
    ] {
        fs::write(scene.outside.join("b.dyb"), content).unwrap();
        assert_eq!(scene.backup().err(), refusal, "{} bytes", content.len());
    }
    let nowhere = Backup::open(scene.outside.join("nowhere.dyb")).err();
    assert_eq!(nowhere, Some(Refusal::Unreadable));
    let folder = Backup::open(scene.outside.clone()).err();
    assert_eq!(folder, Some(Refusal::NotABackup));
    let relative = Backup::open(PathBuf::from("b.dyb")).err();
    assert_eq!(relative, Some(Refusal::OutOfReach));
    scene.is_as_before();
}

#[cfg(unix)]
#[test]
fn a_link_a_second_name_and_a_pipe_are_refused_without_waiting() {
    let scene = Scene::new(json!({ "does": "restore" }));
    let file = scene.outside.join("b.dyb");
    let link = scene.outside.join("link.dyb");
    std::os::unix::fs::symlink(&file, &link).unwrap();
    assert_eq!(Backup::open(link).err(), Some(Refusal::OutOfReach));
    let pipe = scene.outside.join("pipe.dyb");
    let made = Command::new("mkfifo").arg(&pipe).status();
    assert!(made.expect("mkfifo").success());
    assert_eq!(Backup::open(pipe).err(), Some(Refusal::NotABackup));
    fs::hard_link(&file, scene.outside.join("second.dyb")).unwrap();
    assert_eq!(Backup::open(file).err(), Some(Refusal::OutOfReach));
}

#[test]
fn no_words_for_the_owner_name_a_file() {
    let refusals = [
        Refusal::OutOfReach,
        Refusal::Unreadable,
        Refusal::NotABackup,
        Refusal::NotWhole,
        Refusal::Newer,
        Refusal::WrongCode,
        Refusal::Damaged,
        Refusal::NotEmpty,
        Refusal::NoSpace,
        Refusal::Stopped,
        Refusal::KeyStore("STORE_UNAVAILABLE"),
        Refusal::Leftover(RESTORE_UNFINISHED),
        Refusal::FilesChanged,
        Refusal::Failed("RESTORE_FAILED".into()),
    ];
    let words: Vec<_> = refusals.iter().map(ToString::to_string).collect();
    for (at, text) in words.iter().enumerate() {
        assert!(text.ends_with('.') && !text.contains(['/', '\\']), "{text}");
        assert!(!words[..at].contains(text), "twice: {text}");
    }
}

/// The hub that `scripts/stage-hub.ts` puts beside a debug build, with a backup that the hub's own
/// code makes.
#[test]
#[ignore = "needs the staged hub and the workspace's packages"]
fn the_bundled_hub_refuses_a_damaged_backup_and_then_takes_the_whole_one() {
    let mut scene = Scene::new(Value::Null);
    let bundled: Launch = Box::new(|data| {
        let program = env::current_exe().expect("find this test program");
        let resources = program.ancestors().nth(2).expect("the build folder");
        HubLaunch::bundled(resources, data, env::vars_os()).map_err(|_| "DYTEST_NO_HUB")
    });
    scene.restores = restores(&scene.profile, &scene.store, bundled);
    let file = scene.outside.join("b.dyb");
    fs::remove_file(&file).unwrap();
    let maker = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../hub/test/recovery/fixtures/small-backup.ts");
    let made = Command::new(node()).arg(maker).arg(&file).output().unwrap();
    assert!(made.status.success(), "{made:?}");
    let code = parse_code(str::from_utf8(&made.stdout).unwrap()).expect("no recovery code");
    let wanted = AtomicBool::new(false);

    // Only the hub reads this far.
    let whole = fs::read(&file).unwrap();
    let mut damaged = whole.clone();
    damaged[whole.len() / 2] ^= 1;
    fs::write(&file, damaged).unwrap();
    let refused = scene.bring_back_with(&code, &wanted);
    assert_eq!(refused, Err(Refusal::Damaged));
    scene.is_as_before();

    fs::write(&file, whole).unwrap();
    assert_eq!(scene.bring_back_with(&code, &wanted), Ok(()));
    assert_eq!(scene.restores.settle(), Ok(()));
    assert!(scene.restores.waits_for_pin() && scene.key().is_some());
    assert_eq!(scene.restores.has_room(), Ok(false));
    assert!(scene.profile.join("draftyak.db").is_file());
    assert_eq!(scene.names("restored-hub"), Vec::<String>::new());
}
