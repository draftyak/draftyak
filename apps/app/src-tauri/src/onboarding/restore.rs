//! The window that brings a hub back from a backup. It asks for the file, the recovery code and the
//! hub's new PIN, and the page learns none of them. The hub is made beside the window, which can call
//! that off. Once it is made, it starts and gets its PIN also without the window.

use std::{
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use draftyak_recovery_capsule::parse_code;
use tokio::{
    task::{spawn, spawn_blocking},
    time::sleep,
};
use zeroize::Zeroizing;

use super::{
    blocking,
    done::Done,
    key_store,
    recovery::RecoveryKeeper,
    restored::{NOTES, RestoredPanel, finish, give_pin},
    setup::{LENGTH, MISMATCH, PIN_DIGITS, is_pin},
    steps::{Host, HubStage, Open},
};
use crate::{
    approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Tone, Work},
    restore::{Backup, Refusal, Restore, Restores},
};

const CHOOSE: &str = "choose";
const RESTORE: &str = "restore";
const AGAIN: &str = "again";
const STOP: &str = "stop";
const LATER: &str = "later";

const CODE: &str = "code";
const PIN: &str = "pin";
const PIN_AGAIN: &str = "pin-again";
/// The code with its hyphens has 39 characters. This leaves room for spaces.
const CODE_ROOM: usize = 64;

const LOOK: Duration = Duration::from_millis(300);

const NOT_A_CODE: &str =
    "A recovery code has 8 groups of 4 letters and digits. Compare what you typed with your note.";
const RUNS: &str = "Your hub is coming back already. Wait until that is done.";
const TAKEN: &str = "This computer has a hub by now, or is connected to one. A hub from a backup comes only to a computer without one, so nothing was changed.";

type Chosen = Pin<Box<dyn Future<Output = Result<Option<PathBuf>, &'static str>> + Send>>;
/// Lets the owner choose a backup in the system's dialog.
pub type Choose = Arc<dyn Fn() -> Chosen + Send + Sync>;

/// What the windows of a restore work with.
#[derive(Clone)]
pub(super) struct Tools {
    pub restores: Arc<Restores>,
    pub recovery: Arc<RecoveryKeeper>,
    pub host: Arc<dyn Host>,
    pub choose: Choose,
    /// Keeps the choice that the hub runs here, and starts it.
    pub start: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    pub open: Arc<Open>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum Progress {
    /// Until this is over, the owner can call it off.
    Making,
    /// The hub is made, and starts.
    Starting,
    Refused(Refusal),
    NotStarted,
    /// The hub runs, but didn't take its PIN, for this reason.
    NoPin(String),
    Ready,
}

/// What goes on beside the window.
struct Job {
    progress: Mutex<Progress>,
    stop: AtomicBool,
    /// The window closed.
    left: AtomicBool,
}

impl Job {
    fn progress(&self) -> Progress {
        let progress = self.progress.lock();
        progress.unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn set(&self, next: Progress) {
        *self.progress.lock().unwrap_or_else(PoisonError::into_inner) = next;
    }
}

struct Secrets {
    code: Zeroizing<[u8; 20]>,
    pin: Zeroizing<String>,
}

async fn bring_back(
    tools: Tools,
    restore: Restore,
    backup: Arc<Backup>,
    secrets: Secrets,
    job: Arc<Job>,
) {
    let own = job.clone();
    let made = spawn_blocking(move || {
        let Secrets { code, pin } = secrets;
        let made = restore.bring_back(&backup, &code, &pin, &own.stop);
        made.map(|()| (restore, pin))
    });
    let (restore, pin) = match made.await {
        Ok(Ok(made)) => made,
        Ok(Err(refusal)) => return job.set(Progress::Refused(refusal)),
        Err(_) => {
            return job.set(Progress::Refused(Refusal::Failed(
                "WORK_UNAVAILABLE".into(),
            )));
        }
    };
    job.set(Progress::Starting);
    let end = start(&tools, &pin, &job).await;
    // The windows that the end may bring up expect that no restore runs any more.
    drop(restore);
    job.set(end);
}

async fn start(tools: &Tools, pin: &str, job: &Job) -> Progress {
    let start = tools.start.clone();
    if blocking(move || start()).await.is_err() {
        return Progress::NotStarted;
    }
    let client = loop {
        match (tools.host.stage(), tools.host.client()) {
            (HubStage::Starting, _) => sleep(LOOK).await,
            (HubStage::Ready, Some(client)) => break client,
            _ => return Progress::NotStarted,
        }
    };
    match give_pin(&client, pin).await {
        Ok(()) => {
            // An owner who closed the window still has to learn what isn't as before. If that can't
            // be shown now, the next step of the setup shows it.
            if !job.left.load(Ordering::SeqCst) || tell(tools).await {
                finish(&tools.restores, &tools.recovery).await;
            }
            Progress::Ready
        }
        Err(problem) => Progress::NoPin(problem),
    }
}

async fn tell(tools: &Tools) -> bool {
    let open = tools.open.clone();
    blocking(move || open(Box::new(Done::new(NOTES.to_vec()))))
        .await
        .is_ok()
}

enum View {
    File,
    Secrets(Arc<Backup>),
    /// The password store didn't take the key.
    Store(Arc<Backup>),
    Working {
        backup: Arc<Backup>,
        job: Arc<Job>,
        /// What the form on show says.
        shown: Progress,
    },
    NotStarted,
}

pub(super) struct RestorePanel {
    tools: Tools,
    view: View,
    problem: Option<String>,
}

impl RestorePanel {
    pub fn new(tools: Tools) -> Self {
        Self {
            tools,
            view: View::File,
            problem: None,
        }
    }

    async fn choose(&mut self) {
        let path = match (self.tools.choose)().await {
            Ok(Some(path)) => path,
            Ok(None) => return,
            Err(code) => {
                self.problem = Some(format!(
                    "The window for choosing a file didn't open ({code}). Try again."
                ));
                return;
            }
        };
        let opened = spawn_blocking(move || Backup::open(path)).await;
        match opened.unwrap_or(Err(Refusal::Unreadable)) {
            Ok(backup) => self.view = View::Secrets(Arc::new(backup)),
            Err(refusal) => {
                self.view = View::File;
                self.problem = Some(refusal.to_string());
            }
        }
    }

    /// Checks all that was typed before anything begins.
    fn begin(&mut self, backup: Arc<Backup>, mut press: Press) -> Result<(), String> {
        let mut typed = |name: &str| press.typed.remove(name).unwrap_or_default();
        let (code, pin, again) = (typed(CODE), typed(PIN), typed(PIN_AGAIN));
        let code = parse_code(&code).ok_or(NOT_A_CODE)?;
        if backup.key(&code).is_none() {
            return Err(Refusal::WrongCode.to_string());
        }
        if !is_pin(&pin) {
            return Err(LENGTH.into());
        }
        if *pin != *again {
            return Err(MISMATCH.into());
        }
        let restore = self.tools.restores.begin().ok_or(RUNS)?;
        // The page may have chosen another hub since this window opened. From here on none starts.
        if !self.tools.host.is_free() {
            return Err(TAKEN.into());
        }
        let job = Arc::new(Job {
            progress: Mutex::new(Progress::Making),
            stop: AtomicBool::new(false),
            left: AtomicBool::new(false),
        });
        let secrets = Secrets { code, pin };
        spawn(bring_back(
            self.tools.clone(),
            restore,
            backup.clone(),
            secrets,
            job.clone(),
        ));
        self.view = View::Working {
            backup,
            job,
            shown: Progress::Making,
        };
        Ok(())
    }

    /// Back to where the owner can do something about it.
    fn refused(&mut self, backup: Arc<Backup>, refusal: &Refusal) {
        self.problem = Some(refusal.to_string());
        self.view = match refusal {
            Refusal::KeyStore(_) => View::Store(backup),
            Refusal::WrongCode
            | Refusal::NoSpace
            | Refusal::Stopped
            | Refusal::Leftover(_)
            | Refusal::Failed(_) => View::Secrets(backup),
            _ => View::File,
        };
    }
}

fn text(text: &str) -> Block {
    Block::Text { text: text.into() }
}

fn button(action: &'static str, label: &'static str, style: Style) -> Button {
    Button {
        action,
        label,
        style,
        enabled: true,
    }
}

fn pin(name: &'static str, label: &'static str, hint: Option<&'static str>) -> Block {
    Block::Secret {
        name,
        label,
        hint,
        digits: true,
        max: *PIN_DIGITS.end(),
    }
}

impl Panel for RestorePanel {
    fn form(&self) -> Form {
        let later = button(LATER, "Not now", Style::Plain);
        let close = button(LATER, "Close", Style::Plain);
        let (title, blocks, buttons, waiting) = match &self.view {
            View::File => (
                "Bring your hub back",
                vec![
                    text(
                        "You need a DraftYak backup file, the recovery code that you wrote down for that hub, and a new PIN.",
                    ),
                    Block::Notice {
                        tone: Tone::Warning,
                        text: "If DraftYak still runs on your old computer, quit it there first. Until then, messages that you approved there can still go out from it.".into(),
                    },
                    text("Nothing goes out from this computer until you approve it here again."),
                ],
                vec![
                    button(CHOOSE, "Choose the backup file", Style::Main),
                    later,
                ],
                false,
            ),
            View::Secrets(_) => (
                "Open your backup",
                vec![
                    text(
                        "Type the recovery code of the hub that made this backup. Then choose a new PIN. DraftYak asks for it before it sends a message, and the PIN that this hub had before no longer counts.",
                    ),
                    // Shown and kept, because it has to be compared with a note.
                    Block::Entry {
                        name: CODE,
                        label: "Recovery code",
                        hint: Some("8 groups of 4 letters and digits"),
                        max: CODE_ROOM,
                    },
                    pin(PIN, "New PIN", Some("6 to 64 digits")),
                    pin(PIN_AGAIN, "New PIN again", None),
                ],
                vec![
                    button(RESTORE, "Bring the hub back", Style::Main),
                    button(CHOOSE, "Choose another file", Style::Plain),
                    later,
                ],
                false,
            ),
            View::Store(_) => (
                key_store::TITLE,
                key_store::help(),
                vec![button(AGAIN, "Try again", Style::Main), close],
                false,
            ),
            View::Working {
                shown: Progress::Starting,
                ..
            } => (
                "Your hub is coming back",
                vec![text(
                    "Your hub is made, and DraftYak starts it with your new PIN. Leave this window open: it then says what you have to do next.",
                )],
                vec![close],
                true,
            ),
            View::Working { job, .. } => {
                let stopping = job.stop.load(Ordering::SeqCst);
                (
                    "Your hub is coming back",
                    vec![text(if stopping {
                        "DraftYak stops and clears what it had begun."
                    } else {
                        "DraftYak checks the whole backup and makes your hub from it. A large backup takes some minutes. Leave this window open: if you close it, DraftYak stops and clears what it had begun."
                    })],
                    vec![Button {
                        enabled: !stopping,
                        ..button(STOP, "Stop", Style::Plain)
                    }],
                    true,
                )
            }
            View::NotStarted => (
                "Your hub is back, but it didn't start",
                vec![text(
                    "DraftYak's main window says why, and what helps. Once the hub runs, DraftYak asks for your new PIN again.",
                )],
                vec![button(LATER, "Close", Style::Main)],
                false,
            ),
        };
        Form {
            title,
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match (press.action.as_str(), &self.view) {
                (LATER, _) => return Next::Close,
                (CHOOSE, View::File | View::Secrets(_)) => self.choose().await,
                (RESTORE, View::Secrets(backup)) => {
                    let backup = backup.clone();
                    self.problem = self.begin(backup, press).err();
                }
                (AGAIN, View::Store(backup)) => self.view = View::Secrets(backup.clone()),
                (STOP, View::Working { job, .. }) => job.stop.store(true, Ordering::SeqCst),
                _ => {}
            }
            Next::Again
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        let View::Working { backup, job, shown } = &mut self.view else {
            return None;
        };
        let progress = job.progress();
        if progress == *shown {
            return None;
        }
        let backup = backup.clone();
        match &progress {
            Progress::Making | Progress::Starting => *shown = progress,
            Progress::Refused(refusal) => self.refused(backup, refusal),
            Progress::NotStarted => self.view = View::NotStarted,
            Progress::NoPin(problem) => {
                let panel = RestoredPanel::new(self.tools.clone(), Some(problem.clone()));
                return Some(Next::Open(Box::new(panel)));
            }
            Progress::Ready => {
                return Some(Next::Open(Box::new(Done::new(NOTES.to_vec()))));
            }
        }
        Some(Next::Again)
    }

    fn closed(&mut self) {
        if let View::Working { job, .. } = &self.view {
            job.stop.store(true, Ordering::SeqCst);
            job.left.store(true, Ordering::SeqCst);
        }
    }
}

#[cfg(test)]
pub(super) mod tests;
