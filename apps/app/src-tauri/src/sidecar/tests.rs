use std::env;
use std::path::Path;

use super::*;

#[test]
fn no_hub_starts_when_a_stop_is_queued_behind_its_keys() {
    let (signals, inbox) = mpsc::channel();
    let start = StartFrame::new(&[0x5a; 32], &[1; 16], None);
    for signal in [
        Signal::Material(Ok(start)),
        Signal::Stop { by: Instant::now() },
    ] {
        signals.send(signal).expect("queue a signal");
    }
    // No program, so a start would fail and be reported as a restart.
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
    let (requests, _asked) = mpsc::channel();
    let mut statuses = Vec::new();
    let supervision = Supervision {
        launch: HubLaunch::new(&file, &file, &env::temp_dir(), []).expect("a usable launch"),
        requests,
        policy: Policy::default(),
        on_change: |status| statuses.push(status),
        on_keep_awake: |_| {},
        awake: false,
        restarts: Restarts::new(Policy::default()),
        signals,
        inbox,
        stop_requested: false,
        run: 0,
    };
    assert_eq!(supervision.supervise(), StopOutcome::NotRunning);
    assert_eq!(
        statuses,
        [
            HubStatus::Starting,
            HubStatus::Stopped(StopOutcome::NotRunning)
        ]
    );
}
