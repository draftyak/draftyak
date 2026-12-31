//! `--shutdown-hub` as an installer uses it. This process holds the profiles in place of the running
//! apps, so no window opens.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use draftyak_desktop::native_profile::ProfileRefusal;
use draftyak_desktop::profile::{ProfileChoice, ProfileName};
use draftyak_desktop::shutdown_hub::shut_down;
use draftyak_native_profile_resource::{InstanceListener, NativeProfileOwner};

const PATIENCE: Duration = Duration::from_secs(60);
const SOON: Duration = Duration::from_secs(2);
/// What an app still does after it was asked.
const WORK: Duration = Duration::from_millis(700);
const CLOSE: [u8; 2] = [1, 3];
const LINK: &str = "draftyak://pair#draftyak-pair:v1:RFlURVNU";
const EVERY: ProfileChoice = ProfileChoice::Default;

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

fn number() -> String {
    let next = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{}-{next}", std::process::id())
}

fn wait_until(what: &str, mut happened: impl FnMut() -> bool) {
    let deadline = Instant::now() + PATIENCE;
    while !happened() {
        assert!(Instant::now() < deadline, "still waiting: {what}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn remove(folder: &Path) {
    let deadline = Instant::now() + PATIENCE;
    // Windows removes a folder only once the last handle in it is closed.
    while folder.exists() && fs::remove_dir_all(folder).is_err() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
}

/// A folder of the user that no other account can change, unlike most temporary folders.
fn users_own() -> PathBuf {
    let own = match std::env::var_os("LOCALAPPDATA").filter(|_| cfg!(windows)) {
        Some(local) => PathBuf::from(local),
        None => std::env::home_dir().expect("home folder of the user"),
    };
    let real = fs::canonicalize(own).expect("resolve the user's folder");
    let real = real.to_str().expect("a Unicode folder");
    PathBuf::from(real.strip_prefix(r"\\?\").unwrap_or(real))
}

#[cfg(unix)]
fn set_mode(folder: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;

    fs::set_permissions(folder, fs::Permissions::from_mode(mode)).expect("change who may enter");
}

/// A folder in place of the one that holds the user's profiles.
struct Base(PathBuf);

impl Base {
    fn new() -> Self {
        let folder = users_own().join(format!("DYTEST-{}", number()));
        fs::create_dir(&folder).expect("create the test folder");
        #[cfg(unix)]
        set_mode(&folder, 0o700);
        Self(folder)
    }

    fn app(&self, folder: &str) -> RunningApp {
        RunningApp::start(&self.0.join(folder), true)
    }

    fn shut_down(&self, choice: &ProfileChoice, within: Duration) -> Result<(), ProfileRefusal> {
        shut_down(&self.0, choice, within)
    }
}

impl Drop for Base {
    fn drop(&mut self) {
        remove(&self.0);
    }
}

fn named(name: &str) -> ProfileChoice {
    ProfileChoice::Named(ProfileName::new(name).expect("a profile name"))
}

/// This process in place of the app that has the profile in this folder.
struct RunningApp {
    owner: NativeProfileOwner,
    listener: Option<InstanceListener>,
    asked: Receiver<Vec<u8>>,
}

impl RunningApp {
    fn start(folder: &Path, takes: bool) -> Self {
        let name = folder.file_name().and_then(|name| name.to_str());
        let suffix = name.and_then(|name| name.strip_prefix("draftyak"));
        let suffix = suffix.expect("a profile's folder").replacen('-', ".", 1);
        let identifier = format!("com.draftyak.client{suffix}");
        let owner = NativeProfileOwner::acquire(folder, &identifier).expect("hold the profile");
        let (seen, asked) = mpsc::channel();
        let address = owner.instance_address().expect("address of the profile");
        let listener = address
            .listen(move |message| seen.send(message.to_vec()).is_ok() && takes)
            .expect("listen for further starts");
        Self {
            owner,
            listener: Some(listener),
            asked,
        }
    }

    fn wait_for_request(&self) {
        let request = self.asked.recv_timeout(PATIENCE);
        assert_eq!(request.expect("a request to end"), CLOSE);
    }
}

impl Drop for RunningApp {
    fn drop(&mut self) {
        self.listener.take();
        let _ = self.owner.dispose();
    }
}

#[test]
fn without_a_name_every_profile_is_asked_at_once_and_no_other_folder_is_touched() {
    let base = Base::new();
    let apps = ["draftyak", "draftyak-dytest", "draftyak-dytest-2"].map(|name| base.app(name));
    drop(base.app("draftyak-closed"));
    let others = ["draftyak-notes", "draftyak-", "draftyak_old", "other"];
    for other in others {
        fs::create_dir(base.0.join(other)).expect("create another folder");
    }
    fs::write(base.0.join("draftyak-file"), "DYTEST").expect("create a file");
    let (asked, gone) = (AtomicU32::new(0), AtomicU32::new(0));
    thread::scope(|scope| {
        for app in apps {
            let (asked, gone) = (&asked, &gone);
            scope.spawn(move || {
                app.wait_for_request();
                asked.fetch_add(1, Ordering::SeqCst);
                wait_until("every app is asked", || asked.load(Ordering::SeqCst) == 3);
                gone.fetch_add(1, Ordering::SeqCst);
                drop(app);
            });
        }
        assert_eq!(base.shut_down(&EVERY, PATIENCE), Ok(()));
        assert_eq!(gone.load(Ordering::SeqCst), 3);
    });
    for other in others {
        let mut left = fs::read_dir(base.0.join(other)).expect("look into the other folder");
        assert!(left.next().is_none(), "{other}");
    }
}

#[test]
fn a_named_profile_is_closed_alone() {
    let base = Base::new();
    let (work, other) = (base.app("draftyak-dytest"), base.app("draftyak"));
    thread::scope(|scope| {
        scope.spawn(move || {
            work.wait_for_request();
            thread::sleep(WORK);
        });
        assert_eq!(base.shut_down(&named("dytest"), PATIENCE), Ok(()));
    });
    assert!(other.asked.try_recv().is_err());
}

#[test]
fn one_app_that_stays_is_reported_although_the_others_went() {
    for (takes, refusal) in [
        (true, ProfileRefusal::InUse),
        (false, ProfileRefusal::RequestRefused),
    ] {
        let base = Base::new();
        let goes = base.app("draftyak");
        let stays = RunningApp::start(&base.0.join("draftyak-dytest"), takes);
        thread::scope(|scope| {
            scope.spawn(move || {
                goes.wait_for_request();
                drop(goes);
            });
            assert_eq!(base.shut_down(&EVERY, SOON), Err(refusal));
        });
        stays.wait_for_request();
        assert_eq!(base.shut_down(&named("closed"), SOON), Ok(()));
    }
}

/// Elsewhere a process doesn't see its own locks. The lock's own test uses a second process.
#[cfg(windows)]
#[test]
fn a_hub_that_outlives_its_app_is_waited_for() {
    // The second one was being made from a backup.
    for data in ["", "restoring-hub"] {
        let base = Base::new();
        drop(base.app("draftyak"));
        let run = base.0.join("draftyak").join(data).join("run");
        fs::create_dir_all(&run).expect("create the hub's folder");
        let hub = fs::File::create(run.join("hub.lock")).expect("hold the hub's lock");
        let stays = base
            .shut_down(&EVERY, SOON)
            .expect_err("the hub still runs");
        assert_eq!(stays.code(), "HUB_STOP_UNCONFIRMED");
        thread::scope(|scope| {
            let ended = scope.spawn(move || {
                thread::sleep(WORK);
                let ended = Instant::now();
                drop(hub);
                ended
            });
            assert_eq!(base.shut_down(&EVERY, PATIENCE), Ok(()));
            let returned = Instant::now();
            assert!(ended.join().expect("the hub ends") <= returned);
        });
    }
}

#[test]
fn a_profile_that_other_users_can_change_is_refused_and_its_app_is_not_asked() {
    let base = Base::new();
    let app = base.app("draftyak");
    let folder = base.0.join("draftyak");
    #[cfg(unix)]
    set_mode(&folder, 0o777);
    #[cfg(windows)]
    {
        let everyone = ["/grant", "*S-1-1-0:(OI)(CI)F"];
        let opened = Command::new("icacls").arg(&folder).args(everyone).output();
        assert!(opened.expect("change the folder's rights").status.success());
    }
    assert_eq!(
        base.shut_down(&EVERY, SOON),
        Err(ProfileRefusal::Unavailable)
    );
    assert!(app.asked.try_recv().is_err());
}

/// Where the built app finds one profile. On Windows only the user's own folder can hold it.
struct Place {
    base: PathBuf,
    home: PathBuf,
    name: String,
}

impl Place {
    fn new() -> Self {
        let home = users_own().join(format!("DYTEST-{}", number()));
        let base = if cfg!(windows) {
            users_own()
        } else if cfg!(target_os = "macos") {
            home.join("Library/Application Support")
        } else {
            home.join(".local/share")
        };
        let place = Self {
            base,
            home,
            name: format!("dytest-{}", number()),
        };
        assert!(!place.folder().exists(), "the test profile already exists");
        place
    }

    fn folder(&self) -> PathBuf {
        self.base.join(format!("draftyak-{}", self.name))
    }

    fn shutdown(&self, more: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_draftyak-desktop"));
        command.args(["--profile", &self.name, "--shutdown-hub"]);
        command.args(more).stdin(Stdio::null());
        self.at_home(command)
    }

    fn at_home(&self, mut command: Command) -> Command {
        if cfg!(unix) {
            command.env("HOME", &self.home).env_remove("XDG_DATA_HOME");
        }
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        command
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        remove(&self.folder());
        remove(&self.home);
    }
}

fn succeeded(ended: &Output) {
    assert_eq!(ended.status.code(), Some(0), "{ended:?}");
    assert!(
        ended.stdout.is_empty() && ended.stderr.is_empty(),
        "{ended:?}"
    );
}

#[test]
fn where_no_app_runs_the_command_succeeds_at_once_and_creates_nothing() {
    let place = Place::new();
    let began = Instant::now();
    for more in [&[][..], &[LINK]] {
        succeeded(&place.shutdown(more).output().expect("start the app"));
        assert!(!place.folder().exists());
    }
    assert!(began.elapsed() < Duration::from_secs(20));
}

#[test]
fn two_callers_wait_until_the_running_app_has_let_go() {
    let place = Place::new();
    let app = RunningApp::start(&place.folder(), true);
    let kept = place.folder().join("draftyak.db");
    fs::write(&kept, "DYTEST scheduled sends").expect("write the profile's data");
    let mut callers = [(); 2].map(|()| place.shutdown(&[]).spawn().expect("start the app"));
    app.wait_for_request();
    thread::sleep(WORK);
    let waiting = callers
        .each_mut()
        .map(|caller| caller.try_wait().expect("ask for the exit status"));
    assert_eq!(waiting, [None; 2]);
    drop(app);
    for caller in callers {
        succeeded(&caller.wait_with_output().expect("the end of the command"));
    }
    let data = fs::read(kept).expect("the profile's data");
    assert_eq!(data, b"DYTEST scheduled sends");
}

#[test]
fn a_running_app_that_refuses_gives_another_exit_code() {
    let place = Place::new();
    let app = RunningApp::start(&place.folder(), false);
    let refused = place.shutdown(&[]).output().expect("start the app");
    assert_eq!(refused.status.code(), Some(1));
    assert_eq!(refused.stderr.trim_ascii(), b"DESKTOP_REQUEST_REFUSED");
    app.wait_for_request();
}

/// On Windows this would end the apps of whoever runs the tests.
#[cfg(unix)]
#[test]
fn the_command_without_a_name_ends_every_app_of_the_user() {
    let place = Place::new();
    let names = ["draftyak".to_owned(), format!("draftyak-{}", place.name)];
    let apps = names.map(|name| RunningApp::start(&place.base.join(name), true));
    let mut command = Command::new(env!("CARGO_BIN_EXE_draftyak-desktop"));
    command.arg("--shutdown-hub").stdin(Stdio::null());
    let caller = place.at_home(command).spawn().expect("start the app");
    for app in apps {
        app.wait_for_request();
        drop(app);
    }
    succeeded(&caller.wait_with_output().expect("the end of the command"));
}
