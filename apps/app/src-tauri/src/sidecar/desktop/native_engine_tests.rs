//! Quits a real event loop, because Tauri's mock runtime can't exit. No window opens.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;
use std::{env, fs};

use tauri::{App, Wry};

use super::*;
use crate::hub_child::wire::StartFrame;
use crate::sidecar::{StartMaterialUnavailable, StopOutcome};

const PATIENCE: Duration = Duration::from_secs(60);

/// A data folder with the stand-in hub's plan and journal, removed with the test.
struct DataFolder(PathBuf);

impl DataFolder {
    fn new(name: &str) -> Self {
        let data = env::temp_dir().join(format!("DYTEST-{name}-{}", std::process::id()));
        fs::create_dir(&data).expect("create a data folder");
        Self(data)
    }

    fn assert_events(&self, events: &[&str]) {
        let journal = fs::read_to_string(self.0.join("journal.txt")).expect("read the journal");
        for event in events {
            assert!(journal.contains(&format!(r#"{{"event":"{event}"}}"#)));
        }
    }
}

impl Drop for DataFolder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn material() -> Result<StartFrame, StartMaterialUnavailable> {
    Ok(StartFrame::new(&[0x5a; 32], &[1; 16], None))
}

/// Starts the stand-in hub in Node.
fn launch(DataFolder(data): &DataFolder) -> HubLaunch {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let plan = serde_json::json!({
        "runs": ["serve"],
        "reader": root.join("../../hub/src/kernel/sidecar-input.ts"),
    });
    fs::write(data.join("plan.json"), plan.to_string()).expect("write the plan");
    let node = env::split_paths(&env::var_os("PATH").expect("a search path"))
        .map(|folder| folder.join("node.exe"))
        .find(|file| file.is_file())
        .expect("Node.js on the search path");
    let entry = root.join("tests/sidecar/hub.mjs");
    HubLaunch::new(&node, &entry, data, env::vars_os()).expect("a usable launch")
}

/// An app whose hub is ready, and what the supervisor reports from then on.
fn running(data: &DataFolder) -> (App<Wry>, mpsc::Receiver<HubStatus>) {
    let (changed, statuses) = mpsc::channel();
    let supervisor = HubSupervisor::start(
        launch(data),
        material,
        Policy::default(),
        move |status| {
            let _ = changed.send(status);
        },
        |_| {},
    )
    .expect("start the supervisor");
    while !matches!(
        statuses.recv_timeout(PATIENCE).expect("a ready hub"),
        HubStatus::Ready(_)
    ) {}
    let app = tauri::Builder::<Wry>::default()
        .any_thread()
        .manage(Hub(Mutex::new(State::On(supervisor))))
        .build(tauri::generate_context!())
        .expect("build an app without a window");
    (app, statuses)
}

#[test]
fn a_quit_waits_until_the_hub_has_drained() {
    let data = DataFolder::new("quit");
    let (app, statuses) = running(&data);
    assert_eq!(
        start(app.handle(), material, |_| {}, |_| {}),
        Err("SIDECAR_ALREADY_RUNNING")
    );
    let code = app.run_return(|app, event| {
        if matches!(event, RunEvent::Ready) {
            resumed(app);
            app.exit(3);
            // This one comes while the hub drains and must not cut it short.
            app.exit(4);
        }
        on_event(app, &event);
    });

    assert_eq!(code, 3);
    assert_eq!(
        statuses.try_iter().last(),
        Some(HubStatus::Stopped(StopOutcome::Drained))
    );
    data.assert_events(&["resumed", "shutdown", "drained"]);
}

#[test]
fn an_exit_during_the_drain_waits_until_the_hub_has_drained() {
    let data = DataFolder::new("exit");
    let (app, statuses) = running(&data);
    let (sender, seen) = mpsc::channel();
    let mut asked = false;
    let code = app.run_return(move |app, event| {
        if matches!(event, RunEvent::Ready) {
            app.exit(3);
        }
        on_event(app, &event);
        if matches!(event, RunEvent::ExitRequested { .. }) && !asked {
            asked = true;
            // The end of a session comes like this and can't be held back.
            on_event(app, &RunEvent::Exit);
            sender.send(statuses.try_iter().last()).expect("report it");
            app.exit(5);
        }
    });

    assert_eq!(code, 5);
    assert_eq!(
        seen.recv().expect("the exit came during the drain"),
        Some(HubStatus::Stopped(StopOutcome::Drained))
    );
    data.assert_events(&["shutdown", "drained"]);
}
