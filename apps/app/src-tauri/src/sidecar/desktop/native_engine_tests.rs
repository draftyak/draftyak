//! Quits a real event loop, because Tauri's mock runtime can't exit. No window opens.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;
use std::{env, fs};

use tauri::Wry;

use super::*;
use crate::hub_child::wire::StartFrame;
use crate::sidecar::{StartMaterialUnavailable, StopOutcome};

const PATIENCE: Duration = Duration::from_secs(60);

struct DataFolder(PathBuf);

impl Drop for DataFolder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn material() -> Result<StartFrame, StartMaterialUnavailable> {
    Ok(StartFrame::new(&[0x5a; 32], &[1; 16]))
}

fn launch(data: &Path) -> HubLaunch {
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

#[test]
fn a_quit_waits_until_the_hub_has_drained() {
    let data = env::temp_dir().join(format!("DYTEST-quit-{}", std::process::id()));
    fs::create_dir(&data).expect("create a data folder");
    let data = DataFolder(data);
    let (changed, statuses) = mpsc::channel();
    let supervisor = HubSupervisor::start(
        launch(&data.0),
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
    let journal = fs::read_to_string(data.0.join("journal.txt")).expect("read the journal");
    for event in ["resumed", "shutdown", "drained"] {
        assert!(journal.contains(&format!(r#"{{"event":"{event}"}}"#)));
    }
}
