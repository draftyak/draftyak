//! Runs the supervisor against real Node processes that read the app's frames with the hub's own
//! reader.

use std::env;
use std::fs;
use std::io::{ErrorKind, Read};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use draftyak_desktop::hub_child::HubLaunch;
use draftyak_desktop::hub_child::wire::{HubEndpoint, StartFrame};
use draftyak_desktop::sidecar::{
    HubFailure, HubStatus, HubSupervisor, Policy, StartMaterial, StartMaterialUnavailable,
    StopOutcome,
};
use serde_json::{Value, json};

const MASTER_KEY: [u8; 32] = [0x5a; 32];
const PATIENCE: Duration = Duration::from_secs(60);
/// How long `opens-slowly` is busy with its store.
const OPENS_FOR: Duration = Duration::from_secs(8);
/// Longer than the window of [`one_restart`].
const LONG: Duration = Duration::from_secs(3);

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

fn node() -> PathBuf {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    env::split_paths(&env::var_os("PATH").expect("a search path"))
        .map(|folder| folder.join(name))
        .find(|file| file.is_file())
        .expect("Node.js on the search path")
}

/// Limits that fit a test. Waits for something that should happen stay long, because a loaded
/// machine starts Node slowly.
fn quick() -> Policy {
    Policy {
        health_every: Duration::from_millis(100),
        first_wait: Duration::from_millis(50),
        longest_wait: Duration::from_millis(100),
        ..Policy::default()
    }
}

fn one_restart() -> Policy {
    Policy {
        restarts: 1,
        restart_window: Duration::from_millis(2_500),
        ..quick()
    }
}

struct Scene {
    data: PathBuf,
    meeting: TcpListener,
    /// How long the supervisor stands still when the hub starts to open its store.
    sleep: Duration,
}

impl Scene {
    /// Each entry says what one run of the hub does. The last one repeats. `+child` makes the hub
    /// start another process, `+slow` makes it open its store like `opens-slowly`, `+remark` makes
    /// it say that it goes on without a recovery code, and `+awake` makes it ask for a computer that
    /// stays awake.
    fn new(runs: &[&str]) -> Self {
        Self::opening_for(OPENS_FOR, runs)
    }

    fn opening_for(opens_for: Duration, runs: &[&str]) -> Self {
        let data = env::temp_dir().join(format!(
            "DYTEST-sidecar-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&data).expect("create a data folder");
        let meeting = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen for processes");
        meeting.set_nonblocking(true).expect("poll for processes");
        let apps = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let plan = json!({
            "runs": runs,
            "opensFor": opens_for.as_millis() as u64,
            "reader": apps.join("hub/src/kernel/sidecar-input.ts"),
            "meeting": meeting.local_addr().expect("read the port").port(),
        });
        fs::write(data.join("plan.json"), plan.to_string()).expect("write the plan");
        Self {
            data,
            meeting,
            sleep: Duration::ZERO,
        }
    }

    fn start(&self, policy: Policy) -> Running {
        let mut starts = 0u8;
        self.start_with(policy, move || {
            starts += 1;
            Ok::<_, StartMaterialUnavailable>(StartFrame::new(&MASTER_KEY, &[starts; 16], None))
        })
    }

    fn start_with(&self, policy: Policy, material: impl StartMaterial) -> Running {
        let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/sidecar/hub.mjs");
        let unwanted = [
            ("NODE_OPTIONS", "--bogus"),
            ("DRAFTYAK_MASTER_KEY", "DYTEST"),
        ];
        let variables =
            env::vars_os().chain(unwanted.map(|(name, value)| (name.into(), value.into())));
        let launch =
            HubLaunch::new(&node(), &entry, &self.data, variables).expect("a usable launch");
        let (changed, statuses) = mpsc::channel();
        let (asked, keep_awake) = mpsc::channel();
        let sleep = self.sleep;
        let supervisor = HubSupervisor::start(
            launch,
            material,
            policy,
            move |status| {
                let opening = status == HubStatus::Opening;
                let _ = changed.send(status);
                if opening {
                    std::thread::sleep(sleep);
                }
            },
            move |until| {
                let _ = asked.send(until);
            },
        );
        Running {
            supervisor: supervisor.expect("start the supervisor"),
            statuses,
            keep_awake,
        }
    }

    fn journal(&self) -> Vec<Value> {
        fs::read_to_string(self.data.join("journal.txt"))
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).expect("a journal entry"))
            .collect()
    }

    fn starts(&self) -> Vec<Value> {
        let mut journal = self.journal();
        journal.retain(|entry| entry["event"] == "started");
        journal
    }

    fn events(&self) -> Vec<String> {
        self.journal()
            .iter()
            .map(|entry| entry["event"].as_str().expect("an event").to_owned())
            .collect()
    }

    /// The connections of one `+child` run and of the process it started.
    fn processes(&self) -> [TcpStream; 2] {
        let deadline = Instant::now() + PATIENCE;
        [(); 2].map(|()| {
            let stream = loop {
                match self.meeting.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if Instant::now() > deadline => panic!("nobody connects: {error}"),
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            };
            stream.set_nonblocking(false).expect("use blocking reads");
            stream
                .set_read_timeout(Some(PATIENCE))
                .expect("bound every read");
            stream
        })
    }
}

impl Drop for Scene {
    fn drop(&mut self) {
        let deadline = Instant::now() + PATIENCE;
        // Windows removes a folder only once the last handle in it is closed.
        while fs::remove_dir_all(&self.data).is_err() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

struct Running {
    supervisor: HubSupervisor,
    statuses: mpsc::Receiver<HubStatus>,
    keep_awake: mpsc::Receiver<Option<u64>>,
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

    fn drained(self) {
        assert_eq!(self.supervisor.stop(PATIENCE), StopOutcome::Drained);
        assert_eq!(
            self.statuses.iter().last(),
            Some(HubStatus::Stopped(StopOutcome::Drained))
        );
    }
}

fn assert_gone(streams: [TcpStream; 2]) {
    for mut stream in streams {
        match stream.read(&mut [0; 1]) {
            Ok(0) => {}
            Err(error) if error.kind() == ErrorKind::ConnectionReset => {}
            other => panic!("the process is still there: {other:?}"),
        }
    }
}

#[test]
fn the_hub_reads_its_start_frame_and_sees_only_the_scrubbed_environment() {
    let scene = Scene::new(&["serve"]);
    let running = scene.start(quick());
    let endpoint = running.ready();
    running.supervisor.resumed();
    // Enough for several health checks, which must not count as failures.
    std::thread::sleep(Duration::from_secs(1));
    running.drained();
    assert_eq!(
        scene.events(),
        ["started", "ready", "resumed", "shutdown", "drained"]
    );
    let hid: String = endpoint
        .hid
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(scene.journal()[1]["hid"], hid);

    let start = &scene.starts()[0];
    assert_eq!(start["flags"], json!(["--disable-sigusr1"]));
    assert_eq!(start["arguments"], json!([]));
    assert_eq!(start["inspector"], Value::Null);
    assert_eq!(start["secret"], "01".repeat(16));
    // HKDF-SHA-256 of the master key above, as the hub derives a key for an extension.
    assert_eq!(
        start["key"],
        "537dc8346f4b3a4f31f02767cf8f4b6bd47d07169c549803bebacf9c42cfb611"
    );
    let allowed = [
        "APPDATA",
        "DRAFTYAK_DATA_DIR",
        "HOME",
        "LANG",
        "LC_ALL",
        "LOCALAPPDATA",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "TZ",
        "USERPROFILE",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_RUNTIME_DIR",
    ];
    for name in start["variables"].as_array().expect("variable names") {
        let name = name.as_str().expect("a name");
        // CoreFoundation sets this one in its own process.
        let known = allowed.contains(&name.to_ascii_uppercase().as_str())
            || (cfg!(target_os = "macos") && name == "__CF_USER_TEXT_ENCODING");
        assert!(known, "{name} reached the hub");
    }
}

#[test]
fn a_killed_hub_and_its_children_are_replaced_within_a_minute() {
    let scene = Scene::new(&["crash+child", "serve+child"]);
    let running = scene.start(Policy::default());
    running.ready();
    let first = scene.processes();
    let killed = Instant::now();
    assert_eq!(running.restarting(), (Duration::from_secs(1), None));
    assert_gone(first);
    running.ready();
    assert!(killed.elapsed() < Duration::from_secs(60));
    let second = scene.processes();
    running.drained();
    assert_gone(second);
    let secrets: Vec<_> = scene
        .starts()
        .iter()
        .map(|start| start["secret"].clone())
        .collect();
    assert_eq!(secrets, ["01".repeat(16), "02".repeat(16)]);
}

#[test]
fn a_hub_that_stops_answering_is_replaced() {
    let scene = Scene::new(&["hang+child", "serve"]);
    let running = scene.start(Policy {
        health_timeout: Duration::from_millis(500),
        ..quick()
    });
    running.ready();
    let hanging = scene.processes();
    running.restarting();
    assert_gone(hanging);
    running.ready();
    running.drained();
}

#[test]
fn a_hub_that_does_not_listen_on_its_port_is_replaced() {
    let scene = Scene::new(&["deaf+child", "serve"]);
    let running = scene.start(quick());
    running.ready();
    let deaf = scene.processes();
    running.restarting();
    assert_gone(deaf);
    running.ready();
    running.drained();
}

#[test]
fn a_hub_that_breaks_the_protocol_while_it_opens_its_store_is_replaced_at_once() {
    let scene = Scene::new(&[
        "no-opening",
        "opening-twice",
        "partial-frame",
        "oversized-frame",
        "console-line",
        "serve",
    ]);
    let running = scene.start(Policy {
        start_within: 2 * PATIENCE,
        ..quick()
    });
    assert_eq!(running.next(), HubStatus::Starting);
    running.restarting();
    for _ in 0..4 {
        running.opening();
        running.restarting();
    }
    running.ready();
    running.drained();
    assert_eq!(scene.starts().len(), 6);
}

#[test]
fn a_ready_hub_that_breaks_the_protocol_is_replaced() {
    let scene = Scene::new(&["ready-twice", "opening-late", "serve"]);
    let running = scene.start(quick());
    for _ in 0..2 {
        running.ready();
        running.restarting();
    }
    running.ready();
    running.drained();
    assert_eq!(scene.starts().len(), 3);
}

#[test]
fn a_hub_that_never_opens_its_store_is_replaced() {
    let scene = Scene::new(&["never-opens"]);
    let running = scene.start(Policy {
        start_within: Duration::from_secs(3),
        ..quick()
    });
    assert_eq!(running.next(), HubStatus::Starting);
    running.restarting();
    drop(running);
}

#[test]
fn a_hub_may_open_its_store_for_longer_than_it_may_take_to_start() {
    let scene = Scene::new(&["opens-slowly"]);
    let start_within = Duration::from_secs(5);
    let running = scene.start(Policy {
        start_within,
        ..quick()
    });
    // On a loaded machine an earlier start can take too long.
    while running.next() != HubStatus::Opening {}
    let opening = Instant::now();
    assert!(matches!(running.next(), HubStatus::Ready(_)));
    assert!(opening.elapsed() > start_within);
    running.drained();
}

#[test]
fn a_computer_that_sleeps_leaves_the_hub_its_time_to_open_its_store() {
    let mut scene = Scene::new(&["opens-slowly"]);
    let open_within = Duration::from_secs(5);
    // For the supervisor a sleep is a clock that jumps ahead.
    scene.sleep = open_within + Duration::from_secs(1);
    let running = scene.start(Policy {
        open_within,
        ..quick()
    });
    running.ready();
    running.drained();
    assert_eq!(scene.starts().len(), 1);
}

#[test]
fn a_hub_that_never_finishes_opening_its_store_is_replaced_later_when_that_is_larger() {
    let scene = Scene::new(&["opens-forever+child"]);
    fs::write(scene.data.join("draftyak.db"), vec![0; 1024 * 1024 + 1]).expect("write a store");
    let running = scene.start(Policy {
        open_within: Duration::from_millis(500),
        open_per_mib: Duration::from_millis(750),
        ..quick()
    });
    running.opening();
    let opening = Instant::now();
    let hanging = scene.processes();
    running.restarting();
    let waited = opening.elapsed();
    assert!(waited >= Duration::from_millis(1_500), "{waited:?}");
    assert!(waited < Duration::from_secs(20), "{waited:?}");
    assert_gone(hanging);
    drop(running);
}

#[test]
fn a_quit_ends_a_hub_that_is_still_opening_its_store() {
    let scene = Scene::new(&["opens-forever+child"]);
    let running = scene.start(quick());
    running.opening();
    let processes = scene.processes();
    let asked = Instant::now();
    let outcome = running.supervisor.stop(Duration::from_secs(1));
    assert_eq!(outcome, StopOutcome::Ended);
    assert!(asked.elapsed() >= Duration::from_secs(1));
    assert!(asked.elapsed() < Duration::from_secs(1) + Policy::default().end_within);
    assert_gone(processes);
    assert_eq!(
        running.statuses.iter().collect::<Vec<_>>(),
        [HubStatus::Stopped(StopOutcome::Ended)]
    );
}

#[test]
fn a_quit_waits_for_a_hub_that_finishes_opening_its_store_in_time() {
    let scene = Scene::new(&["opens-slowly"]);
    let running = scene.start(quick());
    running.opening();
    running.drained();
    assert_eq!(scene.events(), ["started", "ready", "shutdown", "drained"]);
}

#[test]
fn a_hub_that_refuses_to_start_is_given_up_after_five_restarts() {
    let scene = Scene::new(&["refuse-key"]);
    let running = scene.start(quick());
    let code = Some("DYTEST_KEY_REFUSED".to_owned());
    for _ in 0..5 {
        running.opening();
        assert_eq!(running.restarting().1, code);
    }
    running.opening();
    assert_eq!(
        running.next(),
        HubStatus::Failed(HubFailure::TooManyRestarts { code })
    );
    assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::NotRunning);
    assert_eq!(scene.events(), ["started"; 6]);
}

#[test]
fn a_refused_recovery_code_is_not_tried_again_and_an_ignored_one_ends_no_hub() {
    let scene = Scene::new(&["crash+remark", "refuse-code"]);
    let running = scene.start(quick());
    running.ready();
    assert_eq!(running.restarting().1, None);
    running.opening();
    assert_eq!(running.next(), HubStatus::Failed(HubFailure::RecoveryCode));
    assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::NotRunning);
    assert_eq!(scene.starts().len(), 2);
}

#[test]
fn a_hub_that_fails_after_each_long_opening_is_given_up() {
    let scene = Scene::opening_for(LONG, &["crash+slow"]);
    let running = scene.start(one_restart());
    running.ready();
    running.restarting();
    running.ready();
    assert_eq!(
        running.next(),
        HubStatus::Failed(HubFailure::TooManyRestarts { code: None })
    );
}

#[test]
fn a_hub_that_fails_after_each_long_wait_for_its_keys_is_given_up() {
    let scene = Scene::new(&["refuse-key"]);
    let running = scene.start_with(one_restart(), || {
        std::thread::sleep(LONG);
        Ok::<_, StartMaterialUnavailable>(StartFrame::new(&MASTER_KEY, &[1; 16], None))
    });
    running.opening();
    let (_, code) = running.restarting();
    running.opening();
    assert_eq!(
        running.next(),
        HubStatus::Failed(HubFailure::TooManyRestarts { code })
    );
}

#[test]
fn a_hub_that_ends_no_longer_keeps_the_computer_awake() {
    let scene = Scene::new(&["crash+awake", "serve+awake"]);
    let running = scene.start(quick());
    let asked = || {
        running
            .keep_awake
            .recv_timeout(PATIENCE)
            .expect("the hub asks, and its end takes that back")
    };
    for expected in [Some(1_800_000_000_000), None, Some(1_800_000_000_000)] {
        assert_eq!(asked(), expected);
    }
    assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::Drained);
    assert_eq!(running.keep_awake.iter().collect::<Vec<_>>(), [None]);
}

#[test]
fn a_quit_ends_a_hub_that_does_not_stop_in_time() {
    let scene = Scene::new(&["ignore-stop+child"]);
    let running = scene.start(quick());
    running.ready();
    let processes = scene.processes();
    let asked = Instant::now();
    let outcome = running.supervisor.stop(Duration::from_secs(1));
    assert_eq!(outcome, StopOutcome::Ended);
    assert!(asked.elapsed() >= Duration::from_secs(1));
    assert!(asked.elapsed() < Duration::from_secs(1) + Policy::default().end_within);
    assert_gone(processes);
    assert_eq!(scene.events(), ["started", "ready", "shutdown"]);
}

#[test]
fn a_quit_reports_a_hub_that_did_not_stop_cleanly() {
    let scene = Scene::new(&["unclean-stop"]);
    let running = scene.start(quick());
    running.ready();
    assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::Ended);
}

#[test]
fn dropping_the_supervisor_ends_the_hub_at_once() {
    let scene = Scene::new(&["ignore-stop+child"]);
    let running = scene.start(quick());
    running.ready();
    let processes = scene.processes();
    drop(running);
    assert_gone(processes);
}

#[test]
fn a_quit_does_not_wait_for_the_next_start() {
    let scene = Scene::new(&["refuse-key"]);
    let running = scene.start(Policy {
        first_wait: PATIENCE,
        longest_wait: PATIENCE,
        ..quick()
    });
    running.opening();
    assert_eq!(running.restarting().0, PATIENCE);
    let asked = Instant::now();
    assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::NotRunning);
    assert!(asked.elapsed() < Duration::from_secs(10));
    assert_eq!(scene.starts().len(), 1);
}

#[test]
fn missing_key_material_keeps_the_hub_off() {
    let refuses = || Err::<StartFrame, _>(StartMaterialUnavailable);
    let breaks = || -> Result<StartFrame, StartMaterialUnavailable> { panic!("DYTEST") };
    for material in [refuses as fn() -> _, breaks] {
        let scene = Scene::new(&["serve"]);
        let running = scene.start_with(quick(), material);
        let seen: Vec<_> = running.statuses.iter().collect();
        assert_eq!(
            seen,
            [
                HubStatus::Starting,
                HubStatus::Failed(HubFailure::StartMaterial)
            ]
        );
        assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::NotRunning);
        assert!(scene.journal().is_empty());
    }
}

#[test]
fn a_quit_does_not_wait_for_key_material_and_no_hub_starts_with_it() {
    let scene = Scene::new(&["serve"]);
    let (answer, prompt) = mpsc::channel::<()>();
    let (returned, material_returned) = mpsc::channel();
    let running = scene.start_with(quick(), move || {
        // As when the system asks the user first.
        let _ = prompt.recv();
        let _ = returned.send(());
        Ok::<_, StartMaterialUnavailable>(StartFrame::new(&MASTER_KEY, &[1; 16], None))
    });
    assert_eq!(running.next(), HubStatus::Starting);
    let asked = Instant::now();
    assert_eq!(running.supervisor.stop(PATIENCE), StopOutcome::NotRunning);
    assert!(asked.elapsed() < Duration::from_secs(10));
    assert_eq!(
        running.statuses.iter().collect::<Vec<_>>(),
        [HubStatus::Stopped(StopOutcome::NotRunning)]
    );
    drop(answer);
    material_returned
        .recv_timeout(PATIENCE)
        .expect("the answer comes too late");
    std::thread::sleep(Duration::from_millis(200));
    assert!(scene.journal().is_empty());
}
