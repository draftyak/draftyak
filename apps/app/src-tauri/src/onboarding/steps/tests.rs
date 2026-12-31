use std::{
    fs,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};

use super::{Choose, Host, HubStage, Steps};
use crate::{
    approval::panel::Panel,
    master_key::{HubStartMaterial, LaunchSecret},
    onboarding::{
        FirstRun,
        choice::Choice,
        fixture::{CODES, Scene, press, shown, standing, vector_code},
        restore::tests::Computer,
    },
    shell::Mode,
    sidecar::StartMaterial,
    transport_adapter::{
        HubClient,
        tests::{PROFILE, opened},
    },
};

struct FakeHost {
    client: Option<Arc<HubClient>>,
    stage: Mutex<HubStage>,
    calls: Mutex<Vec<&'static str>>,
    /// A hub runs or knows this computer, so the choice stands.
    fixed: AtomicBool,
}
impl Host for FakeHost {
    fn client(&self) -> Option<Arc<HubClient>> {
        self.client.clone()
    }
    fn stage(&self) -> HubStage {
        *self.stage.lock().unwrap()
    }
    fn start(&self, mode: Mode) -> Result<(), &'static str> {
        self.calls.lock().unwrap().push(match mode {
            Mode::Hub => "hub",
            Mode::Connect => "connect",
        });
        if self.fixed.load(Ordering::SeqCst) {
            return Err("HUB_MODE_FIXED");
        }
        Ok(())
    }
    fn restart(&self) -> Result<(), &'static str> {
        self.calls.lock().unwrap().push("restart");
        Ok(())
    }
    fn is_free(&self) -> bool {
        !self.fixed.load(Ordering::SeqCst)
    }
}

struct App {
    steps: Arc<Steps>,
    host: Arc<FakeHost>,
    panels: Arc<Mutex<Vec<Box<dyn Panel>>>>,
    no_window: Arc<AtomicBool>,
}
impl App {
    /// One that can bring a hub back from a backup.
    fn on(computer: &Computer, client: Option<Arc<HubClient>>, stage: HubStage) -> Self {
        let app = Self::new(&computer.scene, client, stage);
        let steps = Arc::into_inner(app.steps).unwrap();
        let choose: Choose = Arc::new(|| Box::pin(async { Ok(None) }));
        let steps = steps.with_restores(computer.restores.clone(), choose);
        Self {
            steps: Arc::new(steps),
            ..app
        }
    }
    fn new(scene: &Scene, client: Option<Arc<HubClient>>, stage: HubStage) -> Self {
        let host = Arc::new(FakeHost {
            client,
            stage: Mutex::new(stage),
            calls: Mutex::default(),
            fixed: AtomicBool::default(),
        });
        let panels = Arc::<Mutex<Vec<Box<dyn Panel>>>>::default();
        let no_window = Arc::<AtomicBool>::default();
        let (desk, broken) = (panels.clone(), no_window.clone());
        let autostart = scene.autostart();
        let steps = Steps::new(
            Choice::in_folder(&scene.folder.join("")),
            host.clone(),
            scene.keeper(),
            move || Some(autostart.clone()),
            Box::new(move |panel| {
                if broken.load(Ordering::SeqCst) {
                    return Err("DYTEST_WINDOW");
                }
                desk.lock().unwrap().push(panel);
                Ok(())
            }),
        );
        Self {
            steps: Arc::new(steps),
            host,
            panels,
            no_window,
        }
    }
    fn set(&self, stage: HubStage) {
        *self.host.stage.lock().unwrap() = stage;
    }
    async fn ask(&self) -> Result<(), &'static str> {
        self.steps.clone().open_setup().await
    }
    /// The titles of the panels opened since the last look.
    fn opened(&self) -> Vec<Value> {
        let panels = std::mem::take(&mut *self.panels.lock().unwrap());
        panels
            .iter()
            .map(|panel| shown(&**panel)["title"].clone())
            .collect()
    }
    fn calls(&self) -> Vec<&'static str> {
        std::mem::take(&mut self.host.calls.lock().unwrap())
    }
}

#[tokio::test]
async fn the_next_step_is_what_the_hub_and_the_store_still_miss() {
    let scene = Scene::new();
    let script = json!([standing(false), standing(true), standing(true)]);
    let (client, hub) = scene.client(script).await;
    let app = App::new(&scene, Some(client), HubStage::Ready);
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["Set your PIN"]);
    // The app ended right after the hub took the PIN. The code still waits.
    scene.keep(2, &vector_code().0);
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["Your recovery code still waits for you"]);
    scene.codes.remove_record(CODES).unwrap();
    app.ask().await.unwrap();
    assert_eq!(app.opened(), Vec::<Value>::new());
    assert_eq!(hub.stop().requests, 3);
    assert_eq!(app.ask().await, Err("HUB_UNREACHABLE"));
    assert_eq!(app.opened(), Vec::<Value>::new());
}

#[tokio::test]
async fn a_computer_without_its_own_ready_hub_has_nothing_to_set_up() {
    let scene = Scene::new();
    let app = App::new(&scene, None, HubStage::Elsewhere);
    for (stage, code) in [
        (HubStage::Elsewhere, "SETUP_NOT_HERE"),
        (HubStage::Starting, "SETUP_HUB_NOT_READY"),
        (HubStage::Failed, "SETUP_HUB_NOT_READY"),
        (HubStage::Ready, "SETUP_HUB_NOT_READY"),
    ] {
        app.set(stage);
        assert_eq!(app.ask().await, Err(code));
    }
    for stage in [HubStage::Elsewhere, HubStage::Starting, HubStage::Failed] {
        app.set(stage);
        assert_eq!(app.steps.changed().await, Ok(()));
    }
    assert_eq!(app.opened(), Vec::<Value>::new());
}

#[tokio::test]
async fn a_hub_that_no_longer_knows_this_computer_has_nothing_to_set_up() {
    let scene = Scene::new();
    let trust = opened(&TestStore::new(), PROFILE).await;
    let client = Arc::new(HubClient::new(trust));
    let app = App::new(&scene, Some(client), HubStage::Ready);
    for _ in 0..2 {
        assert_eq!(app.steps.changed().await, Ok(()));
    }
    assert_eq!(app.ask().await, Err("HUB_NOT_PAIRED"));
    assert_eq!(app.opened(), Vec::<Value>::new());
}

#[tokio::test]
async fn a_choice_that_can_not_be_read_brings_its_own_window() {
    for (stored, code, title) in [
        (
            "{\"v\":1,\"mode\":\"hub\"}",
            "HUB_MODE_DAMAGED",
            "DraftYak doesn't know any more where your hub is",
        ),
        (
            "{\"v\":2,\"mode\":\"hub\"}\n",
            "HUB_MODE_NEWER",
            "This DraftYak is too old",
        ),
    ] {
        let scene = Scene::new();
        fs::write(scene.folder.join("hub-mode.json"), stored).unwrap();
        let app = App::new(&scene, None, HubStage::Elsewhere);
        assert_eq!(app.steps.resume().await, Err(code));
        for _ in 0..2 {
            app.steps.changed().await.unwrap();
        }
        assert_eq!(app.opened(), [title]);
        app.ask().await.unwrap();
        let mut panel = app.panels.lock().unwrap().pop().unwrap();
        panel.press(press("again", &[], &[])).await;
        let asks_again = code == "HUB_MODE_DAMAGED";
        let next = app.steps.clone().select(Mode::Hub).await;
        assert_eq!(next, if asks_again { Ok(()) } else { Err(code) });
        assert_eq!(app.calls().len(), usize::from(asks_again));
    }
}

#[tokio::test]
async fn the_app_opens_the_setup_by_itself_once_in_a_launch() {
    let scene = Scene::new();
    let script = json!(vec![standing(false); 4]);
    let (client, hub) = scene.client(script).await;
    let app = App::new(&scene, Some(client), HubStage::Starting);
    app.steps.changed().await.unwrap();
    app.set(HubStage::Ready);
    app.no_window.store(true, Ordering::SeqCst);
    assert_eq!(app.steps.changed().await, Err("DYTEST_WINDOW"));
    app.no_window.store(false, Ordering::SeqCst);
    for _ in 0..3 {
        app.steps.changed().await.unwrap();
    }
    assert_eq!(app.opened(), ["Set your PIN"]);
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["Set your PIN"]);
    // A choice starts over, also after the app forgot an earlier hub.
    app.steps.clone().select(Mode::Hub).await.unwrap();
    app.steps.changed().await.unwrap();
    assert_eq!(app.opened(), ["Set your PIN"]);
    assert_eq!(hub.stop().requests, 4);
}

#[tokio::test]
async fn a_start_that_a_panel_asked_for_brings_the_setup_back() {
    let scene = Scene::new();
    fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
    let (client, hub) = scene
        .client(json!([standing(false), standing(false)]))
        .await;
    let app = App::new(&scene, Some(client), HubStage::Ready);
    app.steps.changed().await.unwrap();
    let mut panel = app.panels.lock().unwrap().pop().unwrap();
    assert_eq!(shown(&*panel)["title"], "The hub has to start once more");
    panel.press(press("restart", &[], &[])).await;
    assert_eq!(app.calls(), ["restart"]);
    app.set(HubStage::Starting);
    app.steps.changed().await.unwrap();
    // The hub took the code that waited for it.
    scene.hub_file(94);
    app.set(HubStage::Ready);
    app.steps.changed().await.unwrap();
    assert_eq!(app.opened(), ["Set your PIN"]);
    assert_eq!(hub.stop().requests, 2);
}

const HELP: &str = "DraftYak can't use your password store";

/// The stage of a hub whose start material comes from `records`.
fn stage_of_a_start(scene: &Scene, records: &TestStore) -> HubStage {
    let (folder, keys, keeper) = (scene.folder.join(""), records.clone(), scene.keeper());
    let mut material = HubStartMaterial::new(
        move || Some(folder.clone()),
        move || keys.open_master_key("dytest-master"),
        Box::new(move |hub_there| keeper.code_for_start(hub_there)),
        LaunchSecret::random().unwrap(),
    );
    let refusal = material.last_refusal();
    match material.start_frame() {
        Ok(_) => HubStage::Starting,
        Err(_) => HubStage::failed(refusal.code().unwrap()),
    }
}

#[tokio::test]
async fn a_locked_password_store_brings_help_whatever_it_keeps() {
    let scene = Scene::new();
    fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
    scene.codes.remove_record(CODES).unwrap();
    // The very first start: the store finds nothing, but takes nothing either.
    let records = scene.codes.clone();
    records.lock(true).unwrap();
    let first = stage_of_a_start(&scene, &records);
    // A later one, after the owner confirmed the code: only the hub's own key is there.
    records.lock(false).unwrap();
    assert_eq!(stage_of_a_start(&scene, &records), HubStage::Starting);
    scene.codes.remove_record(CODES).unwrap();
    records.lock(true).unwrap();
    let later = stage_of_a_start(&scene, &records);
    assert_eq!([first, later], [HubStage::StoreFailed; 2]);

    let app = App::new(&scene, None, HubStage::StoreFailed);
    for _ in 0..2 {
        app.steps.changed().await.unwrap();
    }
    let mut help = app.panels.lock().unwrap().pop().unwrap();
    assert_eq!(app.opened(), Vec::<Value>::new());
    assert_eq!(shown(&*help)["title"], HELP);
    assert!(shown(&*help)["problem"].is_null());
    // The window comes back by itself while the store stays locked.
    help.press(press("again", &[], &[])).await;
    assert_eq!(app.calls(), ["restart"]);
    app.set(HubStage::Starting);
    app.steps.changed().await.unwrap();
    app.set(HubStage::StoreFailed);
    app.steps.changed().await.unwrap();
    let help = app.panels.lock().unwrap().pop().unwrap();
    assert_eq!(shown(&*help)["problem"], "It still doesn't work.");
    app.ask().await.unwrap();
    let help = app.panels.lock().unwrap().pop().unwrap();
    assert!(shown(&*help)["problem"].is_null());
}

#[tokio::test]
async fn a_code_that_can_not_be_kept_brings_help_instead_of_a_pin() {
    // The hub runs, but it needs a code, and that can't be read or can't be written.
    for kept in [true, false] {
        let scene = Scene::new();
        fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
        if !kept {
            scene.codes.remove_record(CODES).unwrap();
        }
        let (client, hub) = scene.client(json!([standing(false)])).await;
        let app = App::new(&scene, Some(client), HubStage::Ready);
        scene.codes.lock(true).unwrap();
        app.steps.changed().await.unwrap();
        assert_eq!(app.opened(), [HELP]);
        assert_eq!(hub.stop().requests, 1);
    }
}

#[test]
fn a_failure_tells_by_its_code_what_the_owner_can_do() {
    for (code, stage) in [
        ("RECOVERY_CODE_REFUSED", HubStage::CodeRefused),
        ("STORE_UNAVAILABLE", HubStage::StoreFailed),
        ("STORE_WRITE_FAILED", HubStage::StoreFailed),
        ("STORE_CORRUPT", HubStage::Failed),
        ("HUB_STORE_UNAVAILABLE", HubStage::Failed),
        ("OPEN_REFUSED", HubStage::Failed),
        ("HUB_ENDED_TOO_OFTEN", HubStage::Failed),
    ] {
        assert_eq!(HubStage::failed(code), stage, "{code}");
    }
}

// The app's own host needs the feature.
#[cfg(feature = "desktop")]
#[test]
fn a_hub_that_can_not_open_its_database_brings_no_help_for_the_password_store() {
    use std::time::Duration;

    use tauri::async_runtime::block_on;
    use tokio::time::timeout;

    use crate::hub_host::{HubPhase, tests as hubs};

    let (scene, hub) = (Scene::new(), hubs::Scene::new(&["refuse-store"]));
    let host = Arc::new(hub.host(hubs::accept()));
    let panels = Arc::<Mutex<Vec<Value>>>::default();
    let desk = panels.clone();
    let steps = Arc::new(Steps::new(
        Choice::in_folder(&scene.folder.join("")),
        host.clone(),
        scene.keeper(),
        || None,
        Box::new(move |panel| {
            desk.lock().unwrap().push(shown(&*panel)["title"].clone());
            Ok(())
        }),
    ));
    block_on(steps.clone().select(Mode::Hub)).unwrap();
    let mut states = host.watch();
    let ended = states.wait_for(|state| matches!(state.hub, HubPhase::Failed(_)));
    let ended = block_on(async { timeout(Duration::from_secs(60), ended).await.is_ok() });
    assert!(ended, "{:?}", host.state());
    assert_eq!(block_on(steps.changed()), Ok(()));
    assert_eq!(*panels.lock().unwrap(), Vec::<Value>::new());
    assert_eq!(block_on(steps.open_setup()), Err("SETUP_HUB_NOT_READY"));
    let phase = HubPhase::Failed("HUB_STORE_UNAVAILABLE".into());
    assert_eq!(host.state().hub, phase);
}

#[tokio::test]
async fn a_hub_that_refused_its_code_can_be_replaced() {
    let scene = Scene::new();
    let (client, _hub) = scene.client(json!([])).await;
    let app = App::new(&scene, Some(client), HubStage::CodeRefused);
    for _ in 0..2 {
        app.steps.changed().await.unwrap();
    }
    let mut panel = app.panels.lock().unwrap().pop().unwrap();
    assert_eq!(app.opened(), Vec::<Value>::new());
    assert_eq!(shown(&*panel)["title"], "Your hub needs a fresh start");
    panel.press(press("new", &[], &[])).await;
    assert_eq!(app.calls(), ["restart"]);
    // It was refused again.
    app.steps.changed().await.unwrap();
    assert_eq!(app.opened(), ["Your hub needs a fresh start"]);
}

#[tokio::test]
async fn a_choice_is_kept_for_the_next_launch_and_starts_its_hub() {
    let scene = Scene::new();
    let app = App::new(&scene, None, HubStage::Elsewhere);
    let select = |mode| app.steps.clone().select(mode);
    assert_eq!(app.steps.resume().await, Ok(None));
    assert_eq!(app.calls(), Vec::<&str>::new());
    select(Mode::Hub).await.unwrap();
    select(Mode::Hub).await.unwrap();
    app.host.fixed.store(true, Ordering::SeqCst);
    assert_eq!(select(Mode::Connect).await, Err("HUB_MODE_FIXED"));
    assert_eq!(app.calls(), ["hub", "hub", "connect"]);

    let next = App::new(&scene, None, HubStage::Elsewhere);
    assert_eq!(next.steps.resume().await, Ok(Some(Mode::Hub)));
    assert_eq!(next.calls(), ["hub"]);
    // Nothing runs yet, so the owner may still change their mind.
    next.steps.clone().select(Mode::Connect).await.unwrap();
    let last = App::new(&scene, None, HubStage::Elsewhere);
    assert_eq!(last.steps.resume().await, Ok(Some(Mode::Connect)));
}

#[tokio::test]
async fn a_backup_brings_a_hub_only_to_a_computer_without_one() {
    let computer = Computer::new(&Value::Null);
    let app = App::on(&computer, None, HubStage::Elsewhere);
    let restore = || app.steps.clone().open_restore();
    restore().await.unwrap();
    assert_eq!(app.opened(), ["Bring your hub back"]);

    app.host.fixed.store(true, Ordering::SeqCst);
    assert_eq!(restore().await, Err("RESTORE_NOT_HERE"));
    app.host.fixed.store(false, Ordering::SeqCst);
    let database = computer.scene.folder.join("draftyak.db");
    fs::write(&database, "").unwrap();
    assert_eq!(restore().await, Err("RESTORE_FOLDER_NOT_EMPTY"));
    fs::remove_file(&database).unwrap();
    app.no_window.store(true, Ordering::SeqCst);
    assert_eq!(restore().await, Err("DYTEST_WINDOW"));
    app.no_window.store(false, Ordering::SeqCst);

    let running = computer.restores.begin().unwrap();
    assert_eq!(restore().await, Err("RESTORE_RUNNING"));
    // Another hub would take its place meanwhile.
    let select = || app.steps.clone().select(Mode::Hub);
    assert_eq!(select().await, Err("RESTORE_RUNNING"));
    assert_eq!(app.calls(), Vec::<&str>::new());
    drop(running);
    select().await.unwrap();
    assert_eq!(app.opened(), Vec::<Value>::new());

    let without = App::new(&computer.scene, None, HubStage::Elsewhere);
    let refused = without.steps.clone().open_restore().await;
    assert_eq!(refused, Err("RESTORE_NOT_HERE"));
}

#[tokio::test]
async fn a_hub_that_came_back_before_the_app_ended_starts_and_asks_for_its_pin() {
    let computer = Computer::new(&Value::Null);
    let first = App::on(&computer, None, HubStage::Elsewhere);
    assert_eq!(first.steps.resume().await, Ok(None));
    // Its owner had another hub in mind before, but never connected to it.
    let connect = first.steps.clone().select(Mode::Connect);
    connect.await.unwrap();
    computer.broke_off();
    let second = App::on(&computer, None, HubStage::Elsewhere);
    assert_eq!(second.steps.resume().await, Ok(Some(Mode::Connect)));
    assert!(!computer.has_leftovers());
    computer.came_back();
    let script = json!([standing(false), standing(false), standing(true)]);
    let (client, hub) = computer.scene.client(script).await;
    let app = App::on(&computer, Some(client), HubStage::Starting);
    assert_eq!(app.steps.resume().await, Ok(Some(Mode::Hub)));
    assert_eq!(app.calls(), ["hub"]);

    // While the restore itself goes on, its own window gives the hub the PIN.
    app.set(HubStage::Ready);
    let running = computer.restores.begin().unwrap();
    app.steps.changed().await.unwrap();
    assert_eq!(app.ask().await, Err("SETUP_HUB_NOT_READY"));
    assert_eq!(app.opened(), Vec::<Value>::new());
    drop(running);
    for _ in 0..2 {
        app.steps.changed().await.unwrap();
    }
    assert_eq!(app.opened(), ["Type the PIN of your hub"]);
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["Type the PIN of your hub"]);

    // The app ended after the hub had taken the PIN and before its owner could read what is new.
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["DraftYak is ready"]);
    assert!(!computer.restores.waits_for_pin());
    assert_eq!(hub.stop().requests, 3);

    // From now on the saved choice starts it.
    let next = App::on(&computer, None, HubStage::Elsewhere);
    assert_eq!(next.steps.resume().await, Ok(Some(Mode::Hub)));
    assert_eq!(next.calls(), ["hub"]);
}

#[tokio::test]
async fn a_hub_that_came_back_starts_once_it_was_chosen() {
    let computer = Computer::new(&Value::Null);
    computer.came_back();
    let app = App::on(&computer, None, HubStage::Failed);
    let start = app.steps.restore_tools().unwrap().start;
    start().unwrap();
    // The host held this choice already and had given up.
    assert_eq!(app.calls(), ["hub", "restart"]);
    app.set(HubStage::Starting);
    start().unwrap();
    assert_eq!(app.calls(), ["hub"]);
}
