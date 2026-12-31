//! The one backup of the running app, from the PIN to the saved file. It goes on beside the windows:
//! a page that was closed meanwhile asks how far it is once it is back.

use std::{
    future::{Future, poll_fn},
    io,
    path::{Path, PathBuf},
    pin::{Pin, pin},
    sync::{Arc, Mutex, MutexGuard, PoisonError, mpsc},
    task::Poll,
    time::Duration,
};

use tokio::{
    runtime::Handle,
    sync::{Notify, watch},
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

use super::{Around, Refusal, Snapshot, Step, record, run, suggested_name};
use crate::{
    admin::{self, Reach},
    approval::{
        admin_confirm::Names,
        operation::{self, Asked},
    },
};

const SAVED: &str = "BACKUP_SAVED";
/// A backup is on its way, or it waits for its place.
const BUSY: &str = "BACKUP_BUSY";
/// No backup waits for a place.
const NOT_WAITING: &str = "BACKUP_NOT_WAITING";

pub type Later<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type Choose = dyn Fn(String) -> Later<Result<PathBuf, Refusal>> + Send + Sync;
type Place = fn(&Path, &Path) -> io::Result<()>;
type Folder = dyn Fn() -> Option<PathBuf> + Send + Sync;

pub struct Backup {
    reach: Reach,
    choose: Box<Choose>,
    place: Place,
    folder: Box<Folder>,
    state: Mutex<State>,
    changed: watch::Sender<()>,
}

#[derive(Default)]
struct State {
    /// The approval windows that are open. A new one counts before the old one closes.
    approvals: usize,
    going: Option<(Step, Arc<Run>)>,
    /// How the one before ended.
    ended: Option<Result<(), Refusal>>,
}

/// What ends or continues a running backup.
struct Run {
    stopped: watch::Sender<bool>,
    again: Notify,
    /// Gets an answer once nothing of the backup is left.
    over: Mutex<mpsc::Receiver<()>>,
}

impl Backup {
    /// `choose` asks where the file goes and offers a name, and `place` is [`Around::place`].
    /// `folder` is the profile's own one.
    pub fn new(
        reach: Reach,
        choose: impl Fn(String) -> Later<Result<PathBuf, Refusal>> + Send + Sync + 'static,
        place: Place,
        folder: impl Fn() -> Option<PathBuf> + Send + Sync + 'static,
    ) -> Self {
        Self {
            reach,
            choose: Box::new(choose),
            place,
            folder: Box::new(folder),
            state: Mutex::default(),
            changed: watch::Sender::new(()),
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        let last = self.last();
        let state = self.state();
        let (step, percent, silent, code) = match (&state.going, state.approvals, state.ended) {
            (Some((step, _)), ..) => shown(*step),
            (None, 1.., _) => ("approving", None, false, None),
            (None, 0, None) => ("idle", None, false, None),
            (None, 0, Some(Ok(()))) => ("idle", None, false, Some(SAVED)),
            (None, 0, Some(Err(refusal))) => ("idle", None, false, Some(refusal.code())),
        };
        Snapshot {
            step,
            percent,
            silent,
            code,
            last,
        }
    }

    /// Whether one is on its way, from the moment that its approval is asked for.
    pub fn is_running(&self) -> bool {
        let state = self.state();
        state.going.is_some() || state.approvals > 0
    }

    /// Changes with every snapshot.
    pub fn changes(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }

    /// Makes the operation at the hub and opens the approval window for it. The backup begins once
    /// its owner has confirmed it there with the PIN.
    pub async fn start(self: Arc<Self>) -> Result<(), &'static str> {
        {
            let mut state = self.state();
            if state.going.is_some() {
                return Err(BUSY);
            }
            // So that what ends from now on is always about the new one.
            state.ended = None;
            state.approvals += 1;
        }
        let approval = Approval(self.clone());
        self.changed.send_replace(());
        let asked = Asked::new("data.backup", &[], None).map_err(operation::Refusal::code)?;
        let names = self.reach.hub()?.names().map_err(|failure| failure.code)?;
        let own = self.clone();
        let follow = move |operation| {
            own.follow(names, operation);
            drop(approval);
        };
        admin::open_and_follow(&self.reach, asked, follow).await
    }

    fn follow(self: Arc<Self>, names: Names, operation: String) {
        let (ends, over) = mpsc::channel::<()>();
        let run = Arc::new(Run {
            stopped: watch::Sender::new(false),
            again: Notify::new(),
            over: Mutex::new(over),
        });
        {
            let mut state = self.state();
            // The hub makes one at a time as well.
            if state.going.is_some() {
                return;
            }
            state.going = Some((Step::Making { silent: false }, run.clone()));
        }
        self.changed.send_replace(());
        let runtime = Handle::current();
        let app = App {
            backup: self,
            run,
            runtime: runtime.clone(),
            names,
        };
        runtime.spawn_blocking(move || {
            app.follow(&operation);
            drop(ends);
        });
    }

    /// Asks for the place of a waiting backup once more.
    pub fn choose_again(&self) -> Result<(), &'static str> {
        {
            let mut state = self.state();
            let Some((step @ Step::Waiting(_), run)) = &mut state.going else {
                return Err(NOT_WAITING);
            };
            *step = Step::Choosing;
            run.again.notify_one();
        }
        self.changed.send_replace(());
        Ok(())
    }

    /// Calls a running backup off. Its unfinished file goes with it.
    pub fn stop(&self) {
        if let Some((_, run)) = &self.state().going {
            run.stopped.send_replace(true);
        }
    }

    /// For the end of the app: also waits for the unfinished file to go, but not for longer than
    /// `within`.
    pub fn end(&self, within: Duration) {
        let run = self.state().going.as_ref().map(|(_, run)| run.clone());
        if let Some(run) = run {
            run.stopped.send_replace(true);
            let over = run.over.lock().unwrap_or_else(PoisonError::into_inner);
            let _ = over.recv_timeout(within);
        }
    }

    fn progress(&self, run: &Arc<Run>, now: Step) {
        self.change(run, |state| {
            let Some((step, _)) = &mut state.going else {
                return false;
            };
            std::mem::replace(step, now) != now
        });
    }

    fn finish(&self, run: &Arc<Run>, ended: Result<(), Refusal>) {
        self.change(run, |state| {
            state.going = None;
            state.ended = Some(ended);
            true
        });
    }

    /// Changes what is shown while `run` is the running backup.
    fn change(&self, run: &Arc<Run>, change: impl FnOnce(&mut State) -> bool) {
        let mut state = self.state();
        let current = state
            .going
            .as_ref()
            .is_some_and(|(_, going)| Arc::ptr_eq(going, run));
        if current && change(&mut state) {
            drop(state);
            self.changed.send_replace(());
        }
    }

    fn last(&self) -> Option<i64> {
        let names = self.reach.hub().ok()?.names().ok()?;
        record::last(&(self.folder)()?, &names.hub)
    }

    /// Without this record only the reminder comes too early.
    fn remember(&self, hub: &str) {
        if let Some(folder) = (self.folder)() {
            let now = jiff::Timestamp::now().as_millisecond();
            let _ = record::note(&folder, hub, now);
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// An approval window, until it closes or its owner has confirmed the backup there.
struct Approval(Arc<Backup>);

impl Drop for Approval {
    fn drop(&mut self) {
        self.0.state().approvals -= 1;
        self.0.changed.send_replace(());
    }
}

fn shown(step: Step) -> (&'static str, Option<u8>, bool, Option<&'static str>) {
    match step {
        Step::Making { silent } => ("making", None, silent, None),
        Step::Choosing => ("choosing", None, false, None),
        Step::Waiting(refusal) => ("waiting", None, false, Some(refusal.code())),
        Step::Saving { percent, silent } => ("saving", Some(percent), silent, None),
        Step::Saved => ("saving", Some(100), false, None),
    }
}

/// The running app, as one backup sees it. It works on a thread that may wait.
struct App {
    backup: Arc<Backup>,
    run: Arc<Run>,
    runtime: Handle,
    names: Names,
}

impl App {
    fn follow(&self, operation: &str) {
        let name = suggested_name(&jiff::Zoned::now());
        let ended = run(self, operation, &self.names.device, &name);
        self.backup.finish(&self.run, ended);
    }

    /// Does `work`, or drops it once the backup is called off.
    fn unless_stopped<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        let mut stopped = self.run.stopped.subscribe();
        self.runtime.block_on(async move {
            let mut stopped = pin!(stopped.wait_for(|stopped| *stopped));
            let mut work = pin!(work);
            poll_fn(|context| {
                if stopped.as_mut().poll(context).is_ready() {
                    return Poll::Ready(None);
                }
                work.as_mut().poll(context).map(Some)
            })
            .await
        })
    }
}

impl Around for App {
    fn ask(
        &self,
        route: &'static str,
        id: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<Zeroizing<Vec<u8>>, &'static str> {
        let hub = self.backup.reach.hub()?;
        match self.unless_stopped(hub.ask(route, id, body)) {
            Some(answered) => answered.map_err(|failure| failure.code),
            None => Err(Refusal::Stopped.code()),
        }
    }

    fn choose(&self, name: &str) -> Result<PathBuf, Refusal> {
        self.unless_stopped((self.backup.choose)(name.to_owned()))
            .unwrap_or(Err(Refusal::Stopped))
    }

    fn again(&self, within: Duration) -> bool {
        let pressed = async { timeout(within, self.run.again.notified()).await.is_ok() };
        self.unless_stopped(pressed).unwrap_or(false)
    }

    fn pause(&self, time: Duration) {
        self.unless_stopped(async { sleep(time).await });
    }

    fn stopped(&self) -> bool {
        *self.run.stopped.borrow()
    }

    fn tell(&self, step: Step) {
        if step == Step::Saved {
            self.backup.remember(&self.names.hub);
            // The hub still gets one request, but the file is safe already.
            self.backup.finish(&self.run, Ok(()));
        } else {
            self.backup.progress(&self.run, step);
        }
    }

    fn place(&self, from: &Path, to: &Path) -> io::Result<()> {
        (self.backup.place)(from, to)
    }
}

#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
impl crate::shell::Backups for Backup {
    fn snapshot(&self) -> Snapshot {
        self.snapshot()
    }

    fn changes(&self) -> watch::Receiver<()> {
        self.changes()
    }

    fn start(self: Arc<Self>) -> crate::onboarding::Work {
        Box::pin(self.start())
    }

    fn choose_again(&self) -> Result<(), &'static str> {
        self.choose_again()
    }

    fn stop(&self) {
        self.stop();
    }
}

#[cfg(feature = "desktop")]
pub(crate) use desktop::{install, on_event};

#[cfg(feature = "desktop")]
mod desktop {
    use std::{
        io,
        path::{Path, PathBuf},
        sync::Arc,
        time::Duration,
    };

    use draftyak_sidecar_platform::{disk, files::NewFile};
    use tauri::{AppHandle, Manager, RunEvent, Runtime};
    use tokio::sync::oneshot;

    use super::{Backup, Refusal};
    use crate::{
        admin::Reach, dialogs::native::choose_new, native_profile::desktop::data_directory,
        shell::Backups, tray::native::open_main_then, window_security::MAIN_LABEL,
    };

    const QUESTION: NewFile = NewFile {
        title: "Save the backup of your hub",
        kind: "DraftYak backup",
    };
    /// One write to a slow disk may still be under way.
    const END_WITHIN: Duration = Duration::from_secs(3);

    /// Lets the main window back up the paired hub from now on. It takes the same way to the hub and
    /// to the approval window as every other operation.
    pub(crate) fn install<R: Runtime>(app: &AppHandle<R>) {
        let reach = app.state::<Reach>().inner().clone();
        let (window, profile) = (app.clone(), app.clone());
        let backup = Arc::new(Backup::new(
            reach,
            move |name| {
                let app = window.clone();
                Box::pin(async move { ask_for_place(&app, name).await })
            },
            place,
            move || data_directory(&profile),
        ));
        app.manage(backup.clone() as Arc<dyn Backups>);
        app.manage(backup);
    }

    async fn ask_for_place<R: Runtime>(
        app: &AppHandle<R>,
        name: String,
    ) -> Result<PathBuf, Refusal> {
        // The approval promised this dialog, and the hub may have needed long enough for its owner to
        // close the window that it belongs to.
        let (opened, window) = oneshot::channel();
        open_main_then(app, move |app| {
            let _ = opened.send(app.get_webview_window(MAIN_LABEL));
        });
        let window = window.await.ok().flatten().ok_or(Refusal::NoDialog)?;
        choose_new(&window, QUESTION, name)
            .await
            .map_err(|_| Refusal::NoDialog)?
            .ok_or(Refusal::NoPlace)
    }

    /// Also when the user told the dialog to replace a file: a backup is no reason to lose another.
    pub(super) fn place(from: &Path, to: &Path) -> io::Result<()> {
        disk::place(from, to, false)
    }

    pub(crate) fn on_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
        if let (RunEvent::Exit, Some(backup)) = (event, app.try_state::<Arc<Backup>>()) {
            backup.end(END_WITHIN);
        }
    }
}

#[cfg(test)]
mod tests;
