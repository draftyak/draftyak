//! No hub starts here and no real key store is read.

use std::{
    fs, thread,
    time::{Duration, Instant},
};

use draftyak_transport::key_store::testing::TestStore;
use tauri::{
    App,
    test::{MockRuntime, mock_app},
};
use tokio::time::timeout;

use super::*;
use crate::{
    autostart::tests::Folder,
    hub_host::Preparation,
    onboarding::steps::{Host, Steps},
    pairing::Surroundings,
    sidecar::StartMaterialUnavailable,
    trust::{HubStanding, TrustError},
    upgrade::{
        APP_FILES_CHANGED,
        tests::{Installed, NODE},
    },
};

const PATIENCE: Duration = Duration::from_secs(20);

/// A host whose hub never starts, for the reason with this code.
fn host(records: &TestStore, code: &'static str) -> Arc<HubHost> {
    let records = records.clone();
    let parts = Parts {
        store: Box::new(move || records.open("dytest-wiring").map(DeviceStore::from)),
        launch: Box::new(move || Err(code)),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: ASK_AGAIN,
    };
    let material = || Err(StartMaterialUnavailable);
    let on_ready = Box::new(|_, _| -> Preparation { Box::pin(async { Ok(()) }) });
    Arc::new(HubHost::new(parts, Box::new(material), on_ready).unwrap())
}

/// What one run of the app has, as far as a choice goes.
struct Run {
    _app: App<MockRuntime>,
    around: Around<MockRuntime>,
    steps: Arc<Steps>,
}

impl Run {
    fn new(folder: &Folder, records: &TestStore) -> Self {
        let host = host(records, "DYTEST_NO_HUB");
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
        let deadline = Instant::now() + PATIENCE;
        while self.around.trust().is_none() {
            assert!(Instant::now() < deadline, "the keys stay closed");
            thread::sleep(Duration::from_millis(5));
        }
    }
}

#[test]
fn the_forget_window_hears_only_about_a_hub_that_runs_here() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let run = Run::new(&folder, &records);
    let heard = || forget_window::Host::own_hub(&run.around);
    assert_eq!(heard(), None);
    run.around.host.start(Mode::Hub).unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    while heard() == Some(OwnHub::Starting) {
        assert!(Instant::now() < deadline, "the hub doesn't give up");
        thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(heard(), Some(OwnHub::Failed("DYTEST_NO_HUB".into())));
    run.around.host.start(Mode::Connect).unwrap();
    assert_eq!(heard(), None);
}

#[test]
fn a_forgetting_that_lacks_its_last_step_gets_it_after_a_restart() {
    let (folder, records) = (Folder::new(), TestStore::new());
    // The keys and the choice are gone already.
    let mark = folder.join("hub-forget-unfinished");
    std::fs::write(&mark, "").unwrap();
    let (choice, own) = (Choice::in_folder(&folder.join("")), folder.join(""));
    let parts = Parts {
        store: Box::new(move || {
            let store = DeviceStore::from(records.open("dytest-wiring")?);
            Ok(store.marking_in(&own))
        }),
        launch: Box::new(|| Err("DYTEST_NO_HUB")),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: ASK_AGAIN,
    };
    let material = || Err(StartMaterialUnavailable);
    let on_ready = Box::new(|_, _| -> Preparation { Box::pin(async { Ok(()) }) });
    let host = HubHost::new(parts, Box::new(material), on_ready).unwrap();
    let resume = || onboarding::choice::resume(&choice, |mode| host.start(mode));

    assert_eq!(resume(), Ok(None));
    let deadline = Instant::now() + Duration::from_secs(20);
    while host.device() != Device::Locked {
        assert!(Instant::now() < deadline, "the keys stay closed");
        thread::sleep(Duration::from_millis(5));
    }
    let client = host.client().unwrap();
    let left = crate::forget::ForgetSubject::Unfinished;
    assert_eq!(client.trust().forget_subject(), Some(left.clone()));
    async_runtime::block_on(client.trust().forget_shown(left, || Ok(()))).unwrap();
    host.leave().unwrap();
    assert_eq!((host.state().mode, mark.exists()), (None, false));
    assert_eq!(resume(), Ok(None));
    assert_eq!(host.state().mode, None);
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

#[test]
fn a_hub_whose_forgetting_was_cut_off_stays_locked_after_a_restart() {
    let (folder, records) = (Folder::new(), TestStore::new());
    let open = || records.open("dytest-wiring").map(DeviceStore::from);
    let next = || {
        let store = device_store(Some(folder.join("")), open).unwrap();
        async_runtime::block_on(HubTrust::open(store)).standing()
    };
    assert_eq!(next(), HubStanding::Unpaired);
    fs::write(folder.join("hub-forget-unfinished"), "").unwrap();
    assert_eq!(next(), HubStanding::Unavailable(TrustError::Forgetting));

    let lost = device_store(None, || panic!("the profile isn't held any more"));
    assert_eq!(lost.err(), Some(StoreError::Unavailable));
}

#[test]
fn a_hub_from_a_backup_needs_the_files_that_the_app_started_from() {
    let (installed, app, work) = (Installed::new(), mock_app(), Folder::new());
    let parts = restore_parts(app.handle(), &ProfileChoice::Default, installed.start()).unwrap();
    let refused = || (parts.launch)(&work.join("")).err();
    assert_ne!(refused(), Some(APP_FILES_CHANGED));
    installed.put(2, [NODE]);
    assert_eq!(refused(), Some(APP_FILES_CHANGED));
}

#[test]
fn only_a_code_that_opens_nothing_counts_as_refused() {
    for (code, stage) in [
        ("RECOVERY_CODE_REFUSED", HubStage::CodeRefused),
        ("OPEN_REFUSED", HubStage::Failed),
    ] {
        let host = host(&TestStore::new(), code);
        host.start(Mode::Hub).unwrap();
        let mut states = host.watch();
        let failed = states.wait_for(|state| state.hub == HubPhase::Failed(code.into()));
        async_runtime::block_on(async { timeout(PATIENCE, failed).await.unwrap().map(drop) })
            .unwrap();
        assert_eq!(host.stage(), stage);
    }
}
