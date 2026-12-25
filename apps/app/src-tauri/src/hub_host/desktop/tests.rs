//! No hub starts here and no real key store is read.

use std::{
    thread,
    time::{Duration, Instant},
};

use draftyak_transport::key_store::testing::TestStore;
use tauri::{
    App,
    test::{MockRuntime, mock_app},
};

use super::*;
use crate::{
    autostart::tests::Folder, hub_host::Preparation, onboarding::steps::Steps,
    pairing::Surroundings, sidecar::StartMaterialUnavailable,
};

/// What one run of the app has, as far as a choice goes.
struct Run {
    _app: App<MockRuntime>,
    around: Around<MockRuntime>,
    steps: Arc<Steps>,
}

impl Run {
    fn new(folder: &Folder, records: &TestStore) -> Self {
        let records = records.clone();
        let parts = Parts {
            store: Box::new(move || records.open("dytest-wiring").map(DeviceStore::from)),
            launch: Box::new(|| Err("DYTEST_NO_HUB")),
            refusal: Box::new(|| None),
            policy: Policy::default(),
            ask_again: ASK_AGAIN,
        };
        let material = || Err(StartMaterialUnavailable);
        let on_ready = Box::new(|_, _| -> Preparation { Box::pin(async { Ok(()) }) });
        let host = Arc::new(HubHost::new(parts, Box::new(material), on_ready).unwrap());
        let keeper = RecoveryKeeper::new(|| Err(StoreError::Unavailable), || None);
        let steps = Arc::new(Steps::new(
            Choice::in_folder(&folder.join("")),
            host.clone(),
            Arc::new(keeper),
            || None,
            Box::new(|_| Ok(())),
        ));
        let app = mock_app();
        app.manage(steps.clone() as Arc<dyn FirstRun>);
        let around = Around {
            app: app.handle().clone(),
            host,
        };
        Self {
            _app: app,
            around,
            steps,
        }
    }

    fn resume(&self) -> Result<Option<Mode>, &'static str> {
        async_runtime::block_on(self.steps.resume())
    }

    fn opens_its_keys(&self) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while self.around.trust().is_none() {
            assert!(Instant::now() < deadline, "the keys stay closed");
            thread::sleep(Duration::from_millis(5));
        }
    }
}

#[test]
fn a_pairing_without_an_earlier_choice_is_taken_up_by_the_next_start() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let first = Run::new(&folder, &records);
    assert_eq!(first.resume(), Ok(None));
    first.around.open();
    first.around.open();
    first.opens_its_keys();
    assert!(!first.around.runs_a_hub());
    drop(first);

    let next = Run::new(&folder, &records);
    assert_eq!(next.resume(), Ok(Some(Mode::Connect)));
    next.opens_its_keys();
}
