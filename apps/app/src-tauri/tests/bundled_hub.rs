//! Runs the supervisor against the real hub in `hub-runtime/`, where an installed app has it and
//! where `scripts/stage-hub.ts` puts it for a debug build.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use draftyak_desktop::hub_child::HubLaunch;
use draftyak_desktop::hub_child::wire::{HubEndpoint, StartFrame};
use draftyak_desktop::sidecar::{
    HubFailure, HubStatus, HubSupervisor, Policy, StartMaterialUnavailable, StopOutcome,
};
use draftyak_native_profile_resource::{NativeProfileOwner, hub_is_gone};

const PATIENCE: Duration = Duration::from_secs(120);

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

/// The build folder, which a debug app takes as its resource directory.
fn resources() -> PathBuf {
    let program = env::current_exe().expect("find this test program");
    let folder = program.ancestors().nth(2).expect("the build folder");
    folder.to_owned()
}

fn quick() -> Policy {
    Policy {
        health_every: Duration::from_millis(100),
        health_timeout: Duration::from_secs(1),
        first_wait: Duration::from_millis(50),
        longest_wait: Duration::from_millis(100),
        ..Policy::default()
    }
}

/// A profile that this process holds, as the app does while its hub runs.
struct Profile {
    root: PathBuf,
    owner: NativeProfileOwner,
}

impl Profile {
    fn new() -> Self {
        let base = match env::var_os("LOCALAPPDATA").filter(|_| cfg!(windows)) {
            Some(local) => PathBuf::from(local),
            None => env::home_dir().expect("home folder of the user"),
        };
        let base = fs::canonicalize(base).expect("resolve the base folder");
        let base = base.to_str().expect("a Unicode base folder");
        let root = Path::new(base.strip_prefix(r"\\?\").unwrap_or(base)).join(format!(
            "DYTEST-hub-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let owner = NativeProfileOwner::acquire(&root.join("draftyak"), "com.draftyak.client")
            .expect("hold the profile");
        Self { root, owner }
    }

    fn data(&self) -> PathBuf {
        self.root.join("draftyak")
    }

    fn is_unused(&self) -> bool {
        hub_is_gone(&self.data()).expect("look at the hub's lock")
    }

    fn start(&self, key: u8, policy: Policy) -> Running {
        let launch = HubLaunch::bundled(&resources(), &self.data(), env::vars_os());
        self.run(launch.expect("the staged hub"), key, policy)
    }

    fn run(&self, launch: HubLaunch, key: u8, policy: Policy) -> Running {
        let mut secret = 0u8;
        let material = move || {
            secret += 1;
            Ok::<_, StartMaterialUnavailable>(StartFrame::new(&[key; 32], &[secret; 16], None))
        };
        let (changed, statuses) = mpsc::channel();
        let supervisor = HubSupervisor::start(
            launch,
            material,
            policy,
            move |status| {
                let _ = changed.send(status);
            },
            |_| {},
        );
        Running {
            supervisor: supervisor.expect("start the supervisor"),
            statuses,
        }
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        let _ = self.owner.dispose();
        let deadline = Instant::now() + PATIENCE;
        // Windows removes a folder only once the last handle in it is closed.
        while fs::remove_dir_all(&self.root).is_err() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
    }
}

struct Running {
    supervisor: HubSupervisor,
    statuses: mpsc::Receiver<HubStatus>,
}

impl Running {
    fn next(&self) -> HubStatus {
        self.statuses
            .recv_timeout(PATIENCE)
            .expect("the status changes")
    }

    fn opening(&self) {
        assert_eq!(self.next(), HubStatus::Starting);
        assert_eq!(self.next(), HubStatus::Opening);
    }

    fn ready(&self) -> HubEndpoint {
        self.opening();
        match self.next() {
            HubStatus::Ready(endpoint) => endpoint,
            other => panic!("the hub should be ready: {other:?}"),
        }
    }

    fn restarting(&self) -> (Duration, Option<String>) {
        match self.next() {
            HubStatus::Restarting { wait, code } => (wait, code),
            other => panic!("the hub should restart: {other:?}"),
        }
    }

    fn quit(self) -> StopOutcome {
        self.supervisor.stop(Policy::default().stop_within)
    }
}

enum Fault {
    Kill,
    Hang,
}

/// Does something to the process that listens on the hub's port.
fn harm(port: u16, fault: Fault) {
    let output = if cfg!(windows) {
        let action = match fault {
            Fault::Kill => "Stop-Process -Id $hub -Force",
            Fault::Hang => {
                "$ntdll = Add-Type -PassThru -Name Ntdll -Namespace Dytest -MemberDefinition \
                 '[DllImport(\"ntdll.dll\")] public static extern int NtSuspendProcess(IntPtr p);'; \
                 if ($ntdll::NtSuspendProcess((Get-Process -Id $hub).Handle) -ne 0) { exit 1 }"
            }
        };
        let script = format!(
            "$ErrorActionPreference = 'Stop'; \
             $hub = (Get-NetTCPConnection -LocalPort {port} -State Listen).OwningProcess; {action}"
        );
        Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
    } else {
        let signal = match fault {
            Fault::Kill => "KILL",
            Fault::Hang => "STOP",
        };
        let script = format!("kill -{signal} $(lsof -t -iTCP:{port} -sTCP:LISTEN)");
        Command::new("/bin/sh").args(["-c", &script]).output()
    };
    let output = output.expect("reach the hub's process");
    assert!(output.status.success(), "{output:?}");
}

#[test]
#[ignore = "needs the staged hub"]
fn the_bundled_hub_gets_ready_drains_and_keeps_its_identity() {
    let profile = Profile::new();
    assert!(profile.is_unused());
    let running = profile.start(1, quick());
    let first = running.ready();
    assert!(!profile.is_unused());
    // About thirty health checks, which the hub's device listener has to put up with.
    let quiet = running.statuses.recv_timeout(Duration::from_secs(3));
    assert_eq!(quiet, Err(mpsc::RecvTimeoutError::Timeout));
    assert_eq!(running.quit(), StopOutcome::Drained);
    assert!(profile.is_unused());

    let running = profile.start(1, Policy::default());
    assert_eq!(running.ready().hid, first.hid);
    assert_eq!(running.quit(), StopOutcome::Drained);
}

#[test]
#[ignore = "needs the staged hub"]
fn a_second_hub_is_refused_and_the_first_keeps_running() {
    let profile = Profile::new();
    let first = profile.start(1, quick());
    first.ready();
    let second = profile.start(1, quick());
    second.opening();
    assert_eq!(second.restarting().1.as_deref(), Some("SESSION_ACTIVE"));
    drop(second);
    let quiet = first.statuses.recv_timeout(Duration::from_secs(1));
    assert_eq!(quiet, Err(mpsc::RecvTimeoutError::Timeout));
    assert_eq!(first.quit(), StopOutcome::Drained);
}

#[test]
#[ignore = "needs the staged hub"]
fn a_wrong_key_is_given_up_after_five_restarts_and_harms_nothing() {
    let profile = Profile::new();
    let running = profile.start(1, quick());
    let hid = running.ready().hid;
    assert_eq!(running.quit(), StopOutcome::Drained);

    let code = Some("UNLOCK_REFUSED".to_owned());
    let wrong = profile.start(2, quick());
    for _ in 0..5 {
        wrong.opening();
        assert_eq!(wrong.restarting().1, code);
    }
    wrong.opening();
    assert_eq!(
        wrong.next(),
        HubStatus::Failed(HubFailure::TooManyRestarts { code })
    );
    assert_eq!(wrong.quit(), StopOutcome::NotRunning);

    let running = profile.start(1, quick());
    assert_eq!(running.ready().hid, hid);
    assert_eq!(running.quit(), StopOutcome::Drained);
}

#[test]
#[ignore = "needs the staged hub"]
fn a_killed_hub_is_replaced_within_a_minute() {
    let profile = Profile::new();
    let running = profile.start(1, Policy::default());
    let first = running.ready();
    let killed = Instant::now();
    harm(first.port, Fault::Kill);
    assert_eq!(running.restarting(), (Duration::from_secs(1), None));
    assert_eq!(running.ready().hid, first.hid);
    assert!(killed.elapsed() < Duration::from_secs(60));
    assert_eq!(running.quit(), StopOutcome::Drained);
}

#[test]
#[ignore = "needs the staged hub"]
fn a_hung_hub_is_replaced_within_a_minute() {
    let profile = Profile::new();
    let running = profile.start(1, Policy::default());
    let first = running.ready();
    let hung = Instant::now();
    harm(first.port, Fault::Hang);
    assert_eq!(running.restarting(), (Duration::from_secs(1), None));
    assert_eq!(running.ready().hid, first.hid);
    assert!(hung.elapsed() < Duration::from_secs(60));
    assert_eq!(running.quit(), StopOutcome::Drained);
}

#[test]
#[ignore = "needs the staged hub"]
fn a_quit_while_the_hub_opens_its_store_leaves_a_store_that_opens() {
    let profile = Profile::new();
    for delay in [0, 100, 200, 400, 800] {
        let running = profile.start(1, Policy::default());
        assert_eq!(running.next(), HubStatus::Starting);
        thread::sleep(Duration::from_millis(delay));
        let outcome = running.quit();
        // The first quit can come before there is a process to end.
        let clean = matches!(outcome, StopOutcome::Drained | StopOutcome::NotRunning);
        assert!(clean, "after {delay} ms: {outcome:?}");
    }
    let running = profile.start(1, Policy::default());
    running.ready();
    assert_eq!(running.quit(), StopOutcome::Drained);
}

#[test]
#[ignore = "needs the staged hub and the workspace's packages"]
fn a_quit_gives_up_on_work_that_never_finishes_after_ten_seconds() {
    let profile = Profile::new();
    let node = resources().join(if cfg!(windows) {
        "hub-runtime/node.exe"
    } else {
        "hub-runtime/node"
    });
    let entry = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../hub/test/lifecycle/fixtures/desktop-hub-child.ts");
    let launch = HubLaunch::new(&node, &entry, &profile.data(), env::vars_os());
    let launch = launch.expect("a hub with a held claim");
    let running = profile.run(launch, 1, Policy::default());
    running.ready();
    let asked = Instant::now();
    assert_eq!(running.quit(), StopOutcome::Ended);
    let waited = asked.elapsed();
    assert!(waited >= Duration::from_millis(9_500), "{waited:?}");
    assert!(waited < Duration::from_secs(16), "{waited:?}");
}
