//! Finds the first run's next unfinished step and opens it: when the page asks, and once by itself
//! when the hub is ready.

use std::sync::{Arc, Mutex, PoisonError};

use tokio::sync::Mutex as Turns;

use super::{
    FirstRun, Work, blocking,
    choice::{self, Choice},
    key_store::KeyStorePanel,
    new_hub::NewHubPanel,
    recovery::{RecoveryKeeper, unconfirmed},
    setup::{PinPanel, Tools},
};
use crate::{
    approval::panel::Panel, autostart::Autostart, shell::Mode, transport_adapter::HubClient,
};

/// This app has no hub of its own to set up.
pub const SETUP_NOT_HERE: &str = "SETUP_NOT_HERE";
pub const SETUP_HUB_NOT_READY: &str = "SETUP_HUB_NOT_READY";
const STORE_UNAVAILABLE: &str = "STORE_UNAVAILABLE";

/// How far the app is with the hub that was chosen.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubStage {
    /// Nothing is chosen yet, or the hub runs on another computer.
    Elsewhere,
    Starting,
    Ready,
    /// The hub that runs here refused the recovery code of its start (`RECOVERY_CODE_REFUSED`).
    CodeRefused,
    /// Nothing goes on by itself any more. This counts for a hub on another computer too.
    Failed,
}

/// What the first run needs of the hub's owner in this app.
pub trait Host: Send + Sync {
    fn client(&self) -> Option<Arc<HubClient>>;
    fn stage(&self) -> HubStage;
    /// Takes a choice. Repeating the one that already stands is fine.
    fn start(&self, mode: Mode) -> Result<(), &'static str>;
    fn restart(&self) -> Result<(), &'static str>;
}

/// Shows a panel in the approval window and waits for that.
pub type Open = Box<dyn Fn(Box<dyn Panel>) -> Result<(), &'static str> + Send + Sync>;

pub struct Steps {
    choice: Arc<Choice>,
    host: Arc<dyn Host>,
    recovery: Arc<RecoveryKeeper>,
    autostart: Box<dyn Fn() -> Option<Arc<Autostart>> + Send + Sync>,
    open: Arc<Open>,
    /// Two requests at once must not replace each other's panel half way.
    turns: Turns<()>,
    opened: Arc<Opened>,
}

/// The stage whose open step was shown last. By itself the app doesn't show it again.
#[derive(Default)]
struct Opened(Mutex<Option<HubStage>>);
impl Opened {
    fn last(&self) -> Option<HubStage> {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn set(&self, stage: Option<HubStage>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = stage;
    }
}

impl Steps {
    pub fn new(
        choice: Choice,
        host: Arc<dyn Host>,
        recovery: Arc<RecoveryKeeper>,
        autostart: impl Fn() -> Option<Arc<Autostart>> + Send + Sync + 'static,
        open: Open,
    ) -> Self {
        Self {
            choice: Arc::new(choice),
            host,
            recovery,
            autostart: Box::new(autostart),
            open: Arc::new(open),
            turns: Turns::new(()),
            opened: Arc::default(),
        }
    }

    /// Starts what an earlier run of the app chose. Without a choice nothing starts.
    pub async fn resume(&self) -> Result<Option<Mode>, &'static str> {
        let (choice, host) = (self.choice.clone(), self.host.clone());
        blocking(move || choice::resume(&choice, |mode| host.start(mode))).await
    }

    /// Call this after each change of the hub's state. The first time that the hub is ready, or that
    /// only its owner can help it to start, the open step comes up by itself.
    pub async fn changed(&self) -> Result<(), &'static str> {
        match self.show(false).await {
            // It failed for another reason, and the page has the words for it.
            Err(SETUP_HUB_NOT_READY) => Ok(()),
            shown => shown,
        }
    }

    async fn show(&self, asked: bool) -> Result<(), &'static str> {
        let _turn = self.turns.lock().await;
        let stage = self.host.stage();
        let due = !matches!(stage, HubStage::Elsewhere | HubStage::Starting);
        if !asked && (!due || self.opened.last() == Some(stage)) {
            return Ok(());
        }
        if let Some(panel) = self.next(stage).await? {
            let open = self.open.clone();
            blocking(move || open(panel)).await?;
        }
        self.opened.set(Some(stage));
        Ok(())
    }

    async fn next(&self, stage: HubStage) -> Result<Option<Box<dyn Panel>>, &'static str> {
        match stage {
            HubStage::Elsewhere => return Err(SETUP_NOT_HERE),
            HubStage::Starting => return Err(SETUP_HUB_NOT_READY),
            HubStage::CodeRefused => {
                return Ok(Some(Box::new(NewHubPanel::new(
                    self.host.client(),
                    self.recovery.clone(),
                    self.restart(),
                ))));
            }
            HubStage::Failed => return self.key_store_help().await,
            HubStage::Ready => {}
        }
        let client = self.host.client().ok_or(SETUP_HUB_NOT_READY)?;
        let status = client.status().await.map_err(|error| error.code())?;
        if status.confirmed {
            let panel = unconfirmed(&self.recovery, Vec::new()).await;
            return Ok(panel.map(|panel| Box::new(panel) as Box<dyn Panel>));
        }
        let panel = PinPanel::open(Tools {
            client,
            autostart: (self.autostart)(),
            recovery: self.recovery.clone(),
            restart: self.restart(),
        });
        match panel.await {
            Ok(panel) => Ok(Some(Box::new(panel))),
            Err(STORE_UNAVAILABLE) => self.key_store_help().await,
            Err(code) => Err(code),
        }
    }

    /// Only when the password store is what is missing. The page has words for every other reason.
    async fn key_store_help(&self) -> Result<Option<Box<dyn Panel>>, &'static str> {
        let recovery = self.recovery.clone();
        match blocking(move || recovery.reachable()).await {
            Err(STORE_UNAVAILABLE) => Ok(Some(Box::new(KeyStorePanel::new(
                self.recovery.clone(),
                self.restart(),
            )))),
            _ => Err(SETUP_HUB_NOT_READY),
        }
    }

    /// After a start that a panel asked for, the next step comes up by itself again.
    fn restart(&self) -> Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync> {
        let (host, opened) = (self.host.clone(), self.opened.clone());
        Arc::new(move || {
            opened.set(None);
            host.restart()
        })
    }
}

impl FirstRun for Steps {
    fn select(self: Arc<Self>, mode: Mode) -> Work {
        Box::pin(blocking(move || {
            self.opened.set(None);
            choice::select(&self.choice, mode, |mode| self.host.start(mode))
        }))
    }

    fn open_setup(self: Arc<Self>) -> Work {
        Box::pin(async move { self.show(true).await })
    }
}

#[cfg(test)]
mod tests;
