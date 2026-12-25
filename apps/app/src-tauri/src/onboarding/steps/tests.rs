use std::{
    fs,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use serde_json::{Value, json};

use super::{Host, HubStage, Steps};
use crate::{
    approval::panel::Panel,
    onboarding::{
        FirstRun,
        choice::Choice,
        fixture::{CODES, Scene, press, shown, standing},
    },
    shell::Mode,
    transport_adapter::HubClient,
};

struct FakeHost {
    client: Option<Arc<HubClient>>,
    stage: Mutex<HubStage>,
    calls: Mutex<Vec<&'static str>>,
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
        Ok(())
    }
    fn restart(&self) -> Result<(), &'static str> {
        self.calls.lock().unwrap().push("restart");
        Ok(())
    }
}

struct App {
    steps: Arc<Steps>,
    host: Arc<FakeHost>,
    panels: Arc<Mutex<Vec<Box<dyn Panel>>>>,
    no_window: Arc<AtomicBool>,
}
impl App {
    fn new(scene: &Scene, client: Option<Arc<HubClient>>, stage: HubStage) -> Self {
        let host = Arc::new(FakeHost {
            client,
            stage: Mutex::new(stage),
            calls: Mutex::default(),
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
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["Your recovery code"]);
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

#[tokio::test]
async fn a_missing_password_store_brings_help_instead_of_a_pin() {
    let scene = Scene::new();
    scene.codes.fail_reads(true).unwrap();
    let (client, hub) = scene.client(json!([standing(false)])).await;
    let app = App::new(&scene, Some(client), HubStage::Failed);
    for _ in 0..2 {
        app.steps.changed().await.unwrap();
    }
    assert_eq!(app.opened(), ["Your password store doesn't answer"]);
    scene.codes.fail_reads(false).unwrap();
    app.set(HubStage::Ready);
    app.steps.changed().await.unwrap();
    assert_eq!(app.opened(), ["Set your PIN"]);
    assert_eq!(hub.stop().requests, 1);

    scene.codes.fail_reads(true).unwrap();
    app.set(HubStage::Failed);
    app.ask().await.unwrap();
    let mut help = app.panels.lock().unwrap().pop().unwrap();
    scene.codes.fail_reads(false).unwrap();
    help.press(press("again", &[], &[])).await;
    assert_eq!(app.calls(), ["restart"]);

    // The hub runs, but a code has to be made and can't be kept anywhere.
    let scene = Scene::new();
    fs::remove_file(scene.folder.join("mk.recovery")).unwrap();
    let (client, hub) = scene.client(json!([standing(false)])).await;
    let app = App::new(&scene, Some(client), HubStage::Ready);
    scene.codes.fail_reads(true).unwrap();
    app.ask().await.unwrap();
    assert_eq!(app.opened(), ["Your password store doesn't answer"]);
    assert_eq!(hub.stop().requests, 1);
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
    assert_eq!(app.steps.resume().await, Ok(None));
    assert_eq!(app.calls(), Vec::<&str>::new());
    app.steps.clone().select(Mode::Hub).await.unwrap();
    app.steps.clone().select(Mode::Hub).await.unwrap();
    let refused = app.steps.clone().select(Mode::Connect).await;
    assert_eq!(refused, Err("HUB_MODE_ALREADY_CHOSEN"));
    assert_eq!(app.calls(), ["hub", "hub"]);

    let next = App::new(&scene, None, HubStage::Elsewhere);
    assert_eq!(next.steps.resume().await, Ok(Some(Mode::Hub)));
    assert_eq!(next.calls(), ["hub"]);
}
