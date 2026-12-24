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
    use std::thread;
    use std::time::{Duration, Instant};

    const PATIENCE: Duration = Duration::from_secs(60);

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
            let name = format!("dytest-{}", std::process::id());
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

        /// Closes the app's window, as its close button does.
        fn close(&mut self, index: usize) {
            let child = &mut self.running[index];
            let close = format!("(Get-Process -Id {}).CloseMainWindow()", child.id());
            wait_until("the app ends with its window", || {
                Command::new("powershell")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &close])
                    .output()
                    .expect("ask the window to close");
                thread::sleep(Duration::from_millis(500));
                match child.try_wait().expect("ask for the exit status") {
                    Some(status) => {
                        assert!(status.success(), "{status}");
                        true
                    }
                    None => false,
                }
            });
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
    #[ignore = "opens the app's window"]
    fn a_second_start_hands_over_and_a_quit_frees_the_profile() {
        let mut profile = Profile::new();
        let first = profile.open();
        for arguments in [
            &["--profile", profile.name.as_str()][..],
            &["--profile", profile.name.as_str(), LINK],
        ] {
            let second = run(arguments);
            assert_eq!(second.status.code(), Some(0), "{second:?}");
            assert!(second.stderr.is_empty(), "{second:?}");
        }
        assert!(
            profile.running[first]
                .try_wait()
                .expect("ask for the exit status")
                .is_none(),
            "the first app ended"
        );
        profile.close(first);
        // It only opens a window once the profile is its own.
        let next = profile.open();
        profile.close(next);
    }
}
