//! Starts the built app the way a user or a link does.

use std::process::{Command, Output};

const LINK: &str = "draftyak://pair#draftyak-pair:v1:RFlURVNU";

fn app(arguments: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_draftyak-desktop"));
    command.args(arguments);
    command
}

fn run(arguments: &[&str]) -> Output {
    app(arguments).output().expect("start the app")
}

#[test]
fn malformed_arguments_end_the_start_with_a_fixed_code() {
    for arguments in [
        &["--profile"][..],
        &["--profile", "DYTEST"],
        &["--profile", "dytest", "--profile", "dytest"],
        &["--unknown"],
        &["draftyak://pair#DYTEST-secret"],
        &["draftyak://approve#draftyak-pair:v1:RFlURVNU"],
        &[LINK, LINK],
        &[LINK, "--profile", "dytest"],
        &["--minimized", "--shutdown-hub"],
        &["--minimized", "--minimized"],
        &["--minimized", "draftyak://pair#DYTEST-secret"],
        &["--shutdown-hub", "draftyak://pair#DYTEST-secret"],
        &["--profile", "--minimized"],
    ] {
        let refused = run(arguments);
        assert_eq!(refused.status.code(), Some(1), "{arguments:?}");
        assert!(refused.stdout.is_empty(), "{arguments:?}");
        assert_eq!(
            refused.stderr.trim_ascii(),
            b"DESKTOP_ARGUMENTS_REFUSED",
            "{arguments:?}"
        );
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::process::{Child, Stdio};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};

    use draftyak_native_profile_resource::NativeProfileOwner;

    const PATIENCE: Duration = Duration::from_secs(60);

    static SEQUENCE: AtomicU32 = AtomicU32::new(0);

    fn wait_until(what: &str, mut happened: impl FnMut() -> bool) {
        let deadline = Instant::now() + PATIENCE;
        while !happened() {
            assert!(Instant::now() < deadline, "still waiting: {what}");
            thread::sleep(Duration::from_millis(100));
        }
    }

    struct Profile {
        name: String,
        folder: PathBuf,
        running: Vec<Child>,
    }

    impl Profile {
        fn new() -> Self {
            let number = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let name = format!("dytest-{}-{number}", std::process::id());
            let local = std::env::var_os("LOCALAPPDATA").expect("local data folder of the user");
            let folder = PathBuf::from(local).join(format!("draftyak-{name}"));
            assert!(!folder.exists(), "the test profile already exists");
            Self {
                name,
                folder,
                running: Vec::new(),
            }
        }

        /// Starts the app and waits until it holds the profile.
        fn open(&mut self) -> usize {
            let lock = self.folder.join("native-profile.lock");
            let child = app(&["--profile", &self.name])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("start the app");
            self.running.push(child);
            wait_until("the app takes its profile", || lock.exists());
            self.running.len() - 1
        }

        /// Runs a command on the app's process and returns whether it printed `True`.
        fn process(&self, index: usize, member: &str) -> bool {
            let id = self.running[index].id();
            let output = Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command"])
                .arg(format!("(Get-Process -Id {id}).{member}"))
                .output()
                .expect("look at the app's process");
            output.stdout.trim_ascii() == b"True"
        }

        fn shows_window(&self, index: usize) -> bool {
            self.process(index, "MainWindowHandle -ne 0")
        }

        fn runs(&mut self, index: usize) -> bool {
            let child = &mut self.running[index];
            child.try_wait().expect("ask for the exit status").is_none()
        }

        fn kill(&mut self, index: usize) {
            let child = &mut self.running[index];
            child.kill().expect("end the app");
            child.wait().expect("ask for the exit status");
        }
    }

    impl Drop for Profile {
        fn drop(&mut self) {
            for child in &mut self.running {
                let _ = child.kill();
                let _ = child.wait();
            }
            // The web view's processes let go of their files a little later.
            let deadline = Instant::now() + PATIENCE;
            while self.folder.exists()
                && fs::remove_dir_all(&self.folder).is_err()
                && Instant::now() < deadline
            {
                thread::sleep(Duration::from_millis(200));
            }
        }
    }

    #[test]
    fn a_shutdown_without_a_running_app_succeeds_and_creates_no_profile() {
        let profile = Profile::new();
        let named = ["--profile", &profile.name];
        for arguments in [
            [&named[..], &["--shutdown-hub"]].concat(),
            [&["--shutdown-hub"][..], &named, &[LINK]].concat(),
        ] {
            let ended = run(&arguments);
            assert_eq!(ended.status.code(), Some(0), "{ended:?}");
            assert!(ended.stderr.is_empty(), "{ended:?}");
            assert!(!profile.folder.exists());
        }
    }

    #[test]
    fn a_shutdown_waits_until_the_running_app_has_let_go() {
        // This process stands in for the running app.
        let mut profile = Profile::new();
        let identifier = format!("com.draftyak.client.{}", profile.name);
        let mut owner =
            NativeProfileOwner::acquire(&profile.folder, &identifier).expect("hold the profile");
        let (asked, requests) = mpsc::channel();
        let address = owner.instance_address().expect("address of the profile");
        let listener = address
            .listen(move |message| asked.send(message.to_vec()).is_ok())
            .expect("listen for further starts");
        let asking = app(&["--profile", &profile.name, "--shutdown-hub"])
            .spawn()
            .expect("start the app");
        profile.running.push(asking);
        assert_eq!(requests.recv_timeout(PATIENCE), Ok(vec![1, 3]));
        thread::sleep(Duration::from_secs(1));
        assert!(profile.runs(0));
        drop(listener);
        owner.dispose().expect("release the profile");
        let ended = profile.running[0].wait().expect("ask for the exit status");
        assert!(ended.success(), "{ended:?}");
    }

    #[test]
    #[ignore = "opens the app's window and its tray icon"]
    fn a_further_start_reaches_the_app_until_it_ends() {
        let mut profile = Profile::new();
        let name = profile.name.clone();
        let hand_over = |arguments: &[&str]| {
            let further = run(arguments);
            assert_eq!(further.status.code(), Some(0), "{further:?}");
            assert!(further.stderr.is_empty(), "{further:?}");
        };
        let first = profile.open();
        wait_until("the first window", || profile.shows_window(first));
        hand_over(&["--profile", &name, LINK]);

        wait_until("the window closes", || {
            profile.process(first, "CloseMainWindow()");
            thread::sleep(Duration::from_millis(500));
            !profile.shows_window(first)
        });
        hand_over(&["--profile", &name, "--minimized"]);
        thread::sleep(Duration::from_secs(1));
        assert!(profile.runs(first), "the app stays in the tray");
        assert!(!profile.shows_window(first), "a quiet start opens nothing");
        hand_over(&["--profile", &name]);
        wait_until("the window comes back", || profile.shows_window(first));

        // It only opens a window once the profile is its own.
        profile.kill(first);
        let next = profile.open();
        wait_until("the next app's window", || profile.shows_window(next));
        hand_over(&["--profile", &name, "--shutdown-hub"]);
        assert!(!profile.runs(next), "the shutdown waits for its end");
    }
}
