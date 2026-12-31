//! Finds the first run's next unfinished step and opens it: when the page asks, and once by itself
//! when the hub is ready.

use std::sync::{
    Arc, Mutex, PoisonError,
    atomic::{AtomicBool, Ordering},
};

use tokio::sync::Mutex as Turns;

use super::{
    FirstRun, Work, blocking,
    choice::{self, Choice, ChoiceRefusal},
    done::Done,
    key_store::KeyStorePanel,
    lost_choice::LostChoicePanel,
    new_hub::NewHubPanel,
    recovery::{RecoveryKeeper, unconfirmed},
    restore::{Choose, RestorePanel, Tools as RestoreTools},
    restored::{NOTES, RestoredPanel, finish},
    setup::{PinPanel, Tools},
};
use crate::{
    approval::panel::Panel,
    autostart::Autostart,
    restore::{RESTORE_RUNNING, Restores},
    shell::Mode,
    sidecar::RECOVERY_CODE_REFUSED,
    transport_adapter::HubClient,
};

/// This app has no hub of its own to set up.
pub const SETUP_NOT_HERE: &str = "SETUP_NOT_HERE";
pub const SETUP_HUB_NOT_READY: &str = "SETUP_HUB_NOT_READY";
/// A hub runs here already, or this computer belongs to one.
pub const RESTORE_NOT_HERE: &str = "RESTORE_NOT_HERE";
pub const RESTORE_FOLDER_NOT_EMPTY: &str = "RESTORE_FOLDER_NOT_EMPTY";
/// A hub that has its owner runs on when this computer lost its place there.
const NOT_PAIRED: &str = "HUB_NOT_PAIRED";
/// A password store that is missing, or locked over a key that is there.
const STORE_UNAVAILABLE: &str = "STORE_UNAVAILABLE";
/// One that is locked or has no keyring yet reads a missing key as missing, but takes no new one.
const STORE_WRITE_FAILED: &str = "STORE_WRITE_FAILED";

/// How far the app is with the hub that was chosen.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubStage {
    /// Nothing is chosen yet, or the hub runs on another computer.
    Elsewhere,
    Starting,
    Ready,
    /// The hub that runs here refused the recovery code of its start.
    CodeRefused,
    /// This computer's password store doesn't give out or take a key. This counts for a hub on
    /// another computer too, as [`Self::Failed`] does.
    StoreFailed,
    /// Nothing goes on by itself any more.
    Failed,
}
impl HubStage {
    /// The stage after a failure with this fixed code.
    pub fn failed(code: &str) -> Self {
        match code {
            RECOVERY_CODE_REFUSED => Self::CodeRefused,
            STORE_UNAVAILABLE | STORE_WRITE_FAILED => Self::StoreFailed,
            _ => Self::Failed,
        }
    }
}

/// What the first run needs of the hub's owner in this app.
pub trait Host: Send + Sync {
    fn client(&self) -> Option<Arc<HubClient>>;
    fn stage(&self) -> HubStage;
    /// Takes a choice. Repeating the one that already stands is fine.
    fn start(&self, mode: Mode) -> Result<(), &'static str>;
    fn restart(&self) -> Result<(), &'static str>;
    /// Whether a hub from a backup can be this computer's: none runs here, and it belongs to none.
    fn is_free(&self) -> bool;
}

/// Shows a panel in the approval window and waits for that.
pub type Open = Box<dyn Fn(Box<dyn Panel>) -> Result<(), &'static str> + Send + Sync>;

pub struct Steps {
    choice: Arc<Choice>,
    host: Arc<dyn Host>,
    recovery: Arc<RecoveryKeeper>,
    /// `None` where no hub can come from a backup.
    restore: Option<(Arc<Restores>, Choose)>,
    autostart: Box<dyn Fn() -> Option<Arc<Autostart>> + Send + Sync>,
    open: Arc<Open>,
    /// Two requests at once must not replace each other's panel half way.
    turns: Turns<()>,
    opened: Arc<Opened>,
    /// The help for the password store asked for the start whose end comes next.
    tried: Arc<AtomicBool>,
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
            restore: None,
            autostart: Box::new(autostart),
            open: Arc::new(open),
            turns: Turns::new(()),
            opened: Arc::default(),
            tried: Arc::default(),
        }
    }

    /// `choose` lets the owner pick a backup in the system's dialog.
    pub fn with_restores(mut self, restores: Arc<Restores>, choose: Choose) -> Self {
        self.restore = Some((restores, choose));
        self
    }

    /// Starts what an earlier run of the app chose. A hub that came from a backup right before that
    /// run ended counts as chosen.
    pub async fn resume(&self) -> Result<Option<Mode>, &'static str> {
        let (choice, host, restores) = (self.choice.clone(), self.host.clone(), self.restores());
        blocking(move || {
            // What can't be cleared keeps only a hub from starting, and that start says so.
            if restores.is_some_and(|own| own.settle().is_ok() && own.waits_for_pin()) {
                choice::select(&choice, Mode::Hub, |mode| host.start(mode))?;
                return Ok(Some(Mode::Hub));
            }
            choice::resume(&choice, |mode| host.start(mode))
        })
        .await
    }

    /// Call this after each change of the hub's state. The first time that the hub is ready, or that
    /// only its owner can help it to start, the open step comes up by itself.
    pub async fn changed(&self) -> Result<(), &'static str> {
        match self.show(false).await {
            // Nothing is open here, or the page has the words for it.
            Err(SETUP_NOT_HERE | SETUP_HUB_NOT_READY | NOT_PAIRED) => Ok(()),
            shown => shown,
        }
    }

    async fn show(&self, asked: bool) -> Result<(), &'static str> {
        let _turn = self.turns.lock().await;
        let stage = self.host.stage();
        if !asked && (stage == HubStage::Starting || self.opened.last() == Some(stage)) {
            return Ok(());
        }
        if let Some(panel) = self.next(stage).await? {
            let open = self.open.clone();
            blocking(move || open(panel)).await?;
        }
        self.tried.store(false, Ordering::SeqCst);
        self.opened.set(Some(stage));
        Ok(())
    }

    async fn next(&self, stage: HubStage) -> Result<Option<Box<dyn Panel>>, &'static str> {
        match stage {
            HubStage::Elsewhere => return self.lost_choice().await.map(Some),
            HubStage::Starting => return Err(SETUP_HUB_NOT_READY),
            HubStage::CodeRefused => {
                return Ok(Some(Box::new(NewHubPanel::new(
                    self.host.client(),
                    self.recovery.clone(),
                    self.restart(),
                ))));
            }
            HubStage::StoreFailed => return Ok(Some(self.key_store_help())),
            HubStage::Failed => return Err(SETUP_HUB_NOT_READY),
            HubStage::Ready => {}
        }
        let restores = self.restores();
        if restores.as_ref().is_some_and(|own| own.is_running()) {
            // Its own window goes on with it.
            return Err(SETUP_HUB_NOT_READY);
        }
        let client = self.host.client().ok_or(SETUP_HUB_NOT_READY)?;
        let status = client.status().await.map_err(|error| error.code())?;
        let restored = restores.filter(|own| own.waits_for_pin());
        if status.confirmed {
            if let Some(restores) = restored {
                finish(&restores, &self.recovery).await;
                // The restore ended before its owner could read this.
                return Ok(Some(Box::new(Done::new(NOTES.to_vec()))));
            }
            return Ok(unconfirmed(&self.recovery).await);
        }
        if restored.is_some() {
            let panel = RestoredPanel::new(self.restore_tools()?, None);
            return Ok(Some(Box::new(panel)));
        }
        let panel = PinPanel::open(Tools {
            client,
            autostart: (self.autostart)(),
            recovery: self.recovery.clone(),
            restart: self.restart(),
        });
        match panel.await {
            Ok(panel) => Ok(Some(Box::new(panel))),
            Err(STORE_UNAVAILABLE | STORE_WRITE_FAILED) => Ok(Some(self.key_store_help())),
            Err(code) => Err(code),
        }
    }

    /// Without a choice that can be read nothing starts, and only the file tells why.
    async fn lost_choice(&self) -> Result<Box<dyn Panel>, &'static str> {
        let choice = self.choice.clone();
        let newer = match blocking(move || Ok(choice.read())).await? {
            Err(ChoiceRefusal::Damaged) => false,
            Err(ChoiceRefusal::Newer) => true,
            Ok(_) | Err(ChoiceRefusal::Unavailable) => return Err(SETUP_NOT_HERE),
        };
        Ok(Box::new(LostChoicePanel::new(self.choice.clone(), newer)))
    }

    fn key_store_help(&self) -> Box<dyn Panel> {
        let (tried, restart) = (self.tried.clone(), self.restart());
        let again = Arc::new(move || {
            tried.store(true, Ordering::SeqCst);
            restart()
        });
        Box::new(KeyStorePanel::new(again, self.tried.load(Ordering::SeqCst)))
    }

    fn restores(&self) -> Option<Arc<Restores>> {
        self.restore.as_ref().map(|(restores, _)| restores.clone())
    }

    fn restore_tools(&self) -> Result<RestoreTools, &'static str> {
        let (restores, choose) = self.restore.clone().ok_or(RESTORE_NOT_HERE)?;
        let (choice, host, opened) = (self.choice.clone(), self.host.clone(), self.opened.clone());
        let start = move || {
            opened.set(None);
            choice::select(&choice, Mode::Hub, |mode| host.start(mode))?;
            match host.stage() {
                // The same choice as before a failure starts nothing by itself.
                HubStage::Failed | HubStage::StoreFailed | HubStage::CodeRefused => host.restart(),
                _ => Ok(()),
            }
        };
        Ok(RestoreTools {
            restores,
            recovery: self.recovery.clone(),
            host: self.host.clone(),
            choose,
            start: Arc::new(start),
            open: self.open.clone(),
        })
    }

    async fn show_restore(&self) -> Result<(), &'static str> {
        let _turn = self.turns.lock().await;
        let tools = self.restore_tools()?;
        if tools.restores.is_running() {
            return Err(RESTORE_RUNNING);
        }
        if !self.host.is_free() {
            return Err(RESTORE_NOT_HERE);
        }
        let open = self.open.clone();
        blocking(move || {
            tools.restores.settle()?;
            if !tools.restores.has_room()? {
                return Err(RESTORE_FOLDER_NOT_EMPTY);
            }
            open(Box::new(RestorePanel::new(tools)))
        })
        .await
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
            if self.restores().is_some_and(|own| own.is_running()) {
                return Err(RESTORE_RUNNING);
            }
            self.opened.set(None);
            choice::select(&self.choice, mode, |mode| self.host.start(mode))
        }))
    }

    fn open_setup(self: Arc<Self>) -> Work {
        Box::pin(async move { self.show(true).await })
    }

    fn open_restore(self: Arc<Self>) -> Work {
        Box::pin(async move { self.show_restore().await })
    }
}

#[cfg(test)]
mod tests;
