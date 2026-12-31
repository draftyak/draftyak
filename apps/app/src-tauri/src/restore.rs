//! Brings the hub of a backup file to a profile that has none. The bundled hub makes itself from the
//! file, but only in an empty data folder, and the profile's own folder never is empty. So the hub
//! works in a folder inside that one, and its files move up once it has finished.
//!
//! Two names say how far a restore is, also after a crash. `restoring-hub` isn't finished: neither
//! what is in it nor the key in the credential store belongs to a hub, so both go. `restored-hub` is
//! finished and its files move up. While it stands there empty, the hub waits for its new PIN.

mod file;

use std::{
    ffi::OsString,
    fmt, fs,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
    },
    thread,
    time::Duration,
};

use zeroize::Zeroizing;

use crate::{
    hub_child::{
        HubLaunch, is_hub_file,
        wire::{BackupStart, StartFrame},
    },
    sidecar::{
        HubFailure, HubStatus, HubSupervisor, Policy, StartMaterialUnavailable, StopOutcome,
    },
    upgrade::APP_FILES_CHANGED,
};

pub use file::Backup;

/// No hub starts while one comes back from a backup.
pub const RESTORE_RUNNING: &str = "RESTORE_RUNNING";
/// What a restore left couldn't be cleared or moved up, so no hub starts beside it.
pub const RESTORE_UNFINISHED: &str = "RESTORE_UNFINISHED";
const RESTORE_FAILED: &str = "RESTORE_FAILED";
const PROFILE_LOST: &str = "DESKTOP_PROFILE_UNAVAILABLE";
const FOLDER_UNREADABLE: &str = "HUB_FOLDER_UNREADABLE";

pub(crate) const UNFINISHED: &str = "restoring-hub";
const FINISHED: &str = "restored-hub";
/// Holds the lock of a running hub. Every hub makes its own.
const LOCK_FOLDER: &str = "run";

/// How often a running restore looks whether it is still wanted.
const LOOK: Duration = Duration::from_millis(100);
const TRIES: u32 = 40;
const PAUSE: Duration = Duration::from_millis(50);

/// Where the profile's master key lives. An error is a fixed code, and nothing else takes the key.
pub trait Keys {
    /// Puts this key in the place of any other and makes sure that it can be read again.
    fn keep(&self, key: &[u8; 32]) -> Result<(), &'static str>;
    fn forget(&self) -> Result<(), &'static str>;
}

#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
impl Keys for draftyak_transport::key_store::NativeHubMasterKeyStore {
    fn keep(&self, key: &[u8; 32]) -> Result<(), &'static str> {
        self.keep_for_restored_hub(key)
            .map_err(|error| error.code())
    }
    fn forget(&self) -> Result<(), &'static str> {
        self.forget_without_hub().map_err(|error| error.code())
    }
}

/// Why no hub came back. After each of them the profile is as empty as before.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// The hub can't open the file where it is.
    OutOfReach,
    Unreadable,
    NotABackup,
    /// Shorter or longer than it says.
    NotWhole,
    Newer,
    WrongCode,
    /// The hub looked at the whole file and didn't take it.
    Damaged,
    /// The profile has a hub, or files of one.
    NotEmpty,
    NoSpace,
    /// The credential store didn't take the key, for the reason with this code.
    KeyStore(&'static str),
    /// Its owner called it off.
    Stopped,
    /// Something is left that has to go before a hub can start here.
    Leftover(&'static str),
    /// The app's own files are being replaced, and no hub starts from them.
    FilesChanged,
    Failed(String),
}

impl fmt::Display for Refusal {
    /// One or two plain sentences for its owner. None of them says where the file is.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::OutOfReach => "DraftYak can't use the file where it is. Copy it into a folder on this computer, such as Downloads, and choose the copy.",
            Self::Unreadable => "DraftYak can't read this file. Check that it is still there and that you may open it.",
            Self::NotABackup => "This file isn't a DraftYak backup. Choose another one.",
            Self::NotWhole => "A part of this backup is missing. Copy it once more from where you keep it, or choose another one.",
            Self::Newer => "A newer DraftYak made this backup. Update DraftYak on this computer, then try again.",
            Self::WrongCode => "This recovery code doesn't open this backup. Compare it with your note, group by group. It has to be the code of the hub that made the backup.",
            Self::Damaged => "This backup is damaged, so your hub can't come back from it. Choose another one.",
            Self::NotEmpty => "This computer has a hub already, or files of one, so nothing was changed.",
            Self::NoSpace => "This computer doesn't have enough free space for your hub. Make room, then try again.",
            Self::Stopped => "Your hub wasn't brought back. DraftYak cleared what it had begun.",
            Self::FilesChanged => "DraftYak's own files are being replaced, or some of them are missing, so your hub wasn't brought back. Close this window. Once the files are complete, DraftYak opens again by itself, and you can try again. If this stays, quit DraftYak and open it again. If that doesn't help, install DraftYak again.",
            Self::KeyStore(code) => {
                return write!(f, "This computer's password store didn't take the key of your hub ({code}), and DraftYak keeps it nowhere else. Check that the store is unlocked, then try again.");
            }
            Self::Leftover(code) => {
                return write!(f, "Your hub wasn't brought back, and DraftYak couldn't clear all that it had begun ({code}). Quit DraftYak, open it again and try once more.");
            }
            Self::Failed(code) => {
                return write!(f, "Your hub couldn't be brought back ({code}). DraftYak cleared what it had begun. Try again. If it keeps happening, install DraftYak again.");
            }
        })
    }
}

fn failed(code: &str) -> Refusal {
    Refusal::Failed(code.into())
}

fn not_launched(code: &'static str) -> Refusal {
    if code == APP_FILES_CHANGED {
        Refusal::FilesChanged
    } else {
        failed(code)
    }
}

impl From<io::Error> for Refusal {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Self::NoSpace,
            _ => failed(RESTORE_FAILED),
        }
    }
}

/// The hub's own words for a restore that it refused.
impl From<HubFailure> for Refusal {
    fn from(failure: HubFailure) -> Self {
        let HubFailure::TooManyRestarts { code: Some(code) } = failure else {
            return failed(RESTORE_FAILED);
        };
        match code.as_str() {
            "RESTORE_BACKUP_REFUSED" => Self::Damaged,
            "RESTORE_BACKUP_NEWER" => Self::Newer,
            "RESTORE_FOLDER_NOT_EMPTY" => Self::NotEmpty,
            "RESTORE_NO_SPACE" => Self::NoSpace,
            _ => Self::Failed(code),
        }
    }
}

/// The bundled hub on another data folder.
pub type Launch = Box<dyn Fn(&Path) -> Result<HubLaunch, &'static str> + Send + Sync>;

/// What belongs to one profile.
pub struct Parts {
    /// The profile's data folder, for as long as this app holds it.
    pub folder: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    pub keys: Box<dyn Fn() -> Result<Box<dyn Keys>, &'static str> + Send + Sync>,
    /// Ends this computer's pairing with a hub that ran here before. An error is a fixed code.
    pub unpair: Box<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    pub launch: Launch,
    /// A bootstrap secret that is used once.
    pub secret: Box<dyn Fn() -> Result<Zeroizing<[u8; 16]>, &'static str> + Send + Sync>,
    pub policy: Policy,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Stage {
    Idle,
    /// The hub is being made, and none may start.
    Making,
    /// It is made. It may start, and nobody else asks for its PIN.
    Made,
}

pub struct Restores {
    parts: Parts,
    stage: Mutex<Stage>,
}

impl Restores {
    pub fn new(parts: Parts) -> Self {
        Self {
            parts,
            stage: Mutex::new(Stage::Idle),
        }
    }

    /// Ends what a crash left of a restore. Every start of the profile's hub comes here first,
    /// before it looks for a hub or for the key.
    pub fn settle(&self) -> Result<(), &'static str> {
        let stage = self.stage();
        if *stage == Stage::Making {
            return Err(RESTORE_RUNNING);
        }
        self.tidy(&self.folder()?)
    }

    /// Whether the profile has no hub, so that one can come from a backup.
    pub fn has_room(&self) -> Result<bool, &'static str> {
        let folder = self.folder()?;
        Ok(!holds_hub(&folder)? && !is_there(&folder.join(FINISHED))?)
    }

    /// Whether a hub comes back now, until it has its PIN.
    pub fn is_running(&self) -> bool {
        *self.stage() != Stage::Idle
    }

    /// Whether the hub came from a backup and has yet to get the PIN that was chosen for it.
    pub fn waits_for_pin(&self) -> bool {
        let folder = self.folder();
        folder.is_ok_and(|folder| is_there(&folder.join(FINISHED)) == Ok(true))
    }

    /// The hub has its PIN. A mark that stays only asks once more.
    pub fn has_pin(&self) {
        if let Ok(folder) = self.folder() {
            let _ = fs::remove_dir(folder.join(FINISHED));
        }
    }

    /// `None` while another restore runs.
    pub fn begin(self: &Arc<Self>) -> Option<Restore> {
        let mut stage = self.stage();
        if *stage != Stage::Idle {
            return None;
        }
        *stage = Stage::Making;
        drop(stage);
        Some(Restore(self.clone()))
    }

    fn folder(&self) -> Result<PathBuf, &'static str> {
        (self.parts.folder)().ok_or(PROFILE_LOST)
    }

    fn stage(&self) -> MutexGuard<'_, Stage> {
        self.stage.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn tidy(&self, folder: &Path) -> Result<(), &'static str> {
        move_up(folder).map_err(|_| RESTORE_UNFINISHED)?;
        let finished = folder.join(FINISHED);
        // Without its hub the mark would keep the next one from getting a recovery code.
        if is_there(&finished)? && !holds_hub(folder)? {
            fs::remove_dir(&finished).map_err(|_| RESTORE_UNFINISHED)?;
        }
        let unfinished = folder.join(UNFINISHED);
        if !is_there(&unfinished)? {
            return Ok(());
        }
        // A hub that is here nevertheless would never open again without the key.
        if !holds_hub(folder)? {
            (self.parts.keys)()?.forget()?;
        }
        patiently(|| fs::remove_dir_all(&unfinished))
            .and_then(|()| flush(folder))
            .map_err(|_| RESTORE_UNFINISHED)
    }

    fn make(
        &self,
        work: &Path,
        backup: &Backup,
        secrets: &Secrets<'_>,
        wanted: &dyn Fn() -> Result<(), Refusal>,
    ) -> Result<(), Refusal> {
        let keys = (self.parts.keys)().map_err(Refusal::KeyStore)?;
        // No hub is here that a key from before could open. One in a folder that was moved away is
        // lost from here on. A store that doesn't answer shows it before there is anything to clear.
        keys.forget().map_err(Refusal::KeyStore)?;
        // The folder comes before the key, because it says that the key belongs to no hub yet.
        make_private(work)?;
        wanted()?;
        keys.keep(secrets.key).map_err(Refusal::KeyStore)?;
        wanted()?;
        let bootstrap = (self.parts.secret)().map_err(failed)?;
        let start = BackupStart {
            recovery_code: secrets.code,
            pin: secrets.pin,
            file: backup.path(),
        };
        let start = StartFrame::from_backup(secrets.key, &bootstrap, &start)
            .ok_or_else(|| failed(RESTORE_FAILED))?;
        let launch = (self.parts.launch)(work).map_err(not_launched)?;
        let policy = Policy {
            restarts: 0,
            open_within: self.parts.policy.opens_within(backup.bytes()),
            ..self.parts.policy
        };
        run(launch, start, policy, wanted)
    }
}

struct Secrets<'a> {
    key: &'a [u8; 32],
    code: &'a [u8; 20],
    pin: &'a str,
}

/// The one restore that runs. When it is dropped, hubs start again as they always do.
pub struct Restore(Arc<Restores>);

impl Drop for Restore {
    fn drop(&mut self) {
        *self.0.stage() = Stage::Idle;
    }
}

impl Restore {
    /// Makes the profile's hub from `backup`, with `pin` as its new PIN. The next start of the hub
    /// finds it. This waits for as long as the hub needs for the whole file, and ends soon after
    /// `stop` is set. From the last step on it can't be called off any more.
    pub fn bring_back(
        &self,
        backup: &Backup,
        code: &[u8; 20],
        pin: &str,
        stop: &AtomicBool,
    ) -> Result<(), Refusal> {
        let restores = &self.0;
        let folder = restores.folder().map_err(failed)?;
        let key = backup.key(code).ok_or(Refusal::WrongCode)?;
        restores.tidy(&folder).map_err(Refusal::Leftover)?;
        if !restores.has_room().map_err(failed)? {
            return Err(Refusal::NotEmpty);
        }
        // A hub that can't start is known before anything changes here.
        (restores.parts.launch)(&folder).map_err(not_launched)?;
        let work = folder.join(UNFINISHED);
        let secrets = Secrets {
            key: &key,
            code,
            pin,
        };
        let wanted = || {
            if stop.load(Ordering::SeqCst) {
                return Err(Refusal::Stopped);
            }
            Ok(())
        };
        let made = restores
            .make(&work, backup, &secrets, &wanted)
            // A hub that came back takes its first PIN only from a computer that pairs with it anew.
            .and_then(|()| (restores.parts.unpair)().map_err(Refusal::KeyStore))
            .and_then(|()| Ok(patiently(|| fs::rename(&work, folder.join(FINISHED)))?));
        match made {
            Ok(()) => {
                let _ = flush(&folder);
                *restores.stage() = Stage::Made;
                Ok(())
            }
            Err(refusal) => {
                restores.tidy(&folder).map_err(Refusal::Leftover)?;
                Err(refusal)
            }
        }
    }
}

/// Runs the hub until it has made itself from the backup, and ends it again.
fn run(
    launch: HubLaunch,
    start: StartFrame,
    policy: Policy,
    wanted: &dyn Fn() -> Result<(), Refusal>,
) -> Result<(), Refusal> {
    let mut start = Some(start);
    let material = move || start.take().ok_or(StartMaterialUnavailable);
    let (changed, changes) = mpsc::channel();
    let hub = HubSupervisor::start(
        launch,
        material,
        policy,
        move |status| {
            let _ = changed.send(status);
        },
        |_| {},
    )?;
    let made = loop {
        match changes.recv_timeout(LOOK) {
            Ok(HubStatus::Ready(_)) => break Ok(()),
            Ok(HubStatus::Failed(HubFailure::Cleanup)) => {
                return Err(Refusal::Leftover(RESTORE_UNFINISHED));
            }
            Ok(HubStatus::Failed(failure)) => break Err(failure.into()),
            Ok(_) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break Err(failed(RESTORE_FAILED)),
        }
        if let Err(stopped) = wanted() {
            break Err(stopped);
        }
    };
    match hub.stop(policy.stop_within) {
        StopOutcome::Unconfirmed => Err(Refusal::Leftover(RESTORE_UNFINISHED)),
        _ => made,
    }
}

fn is_there(path: &Path) -> Result<bool, &'static str> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err(FOLDER_UNREADABLE),
    }
}

fn holds_hub(folder: &Path) -> Result<bool, &'static str> {
    let names = names_in(folder).map_err(|_| FOLDER_UNREADABLE)?;
    Ok(names.iter().any(|name| is_hub_file(name)))
}

fn names_in(folder: &Path) -> io::Result<Vec<OsString>> {
    fs::read_dir(folder)?
        .map(|entry| Ok(entry?.file_name()))
        .collect()
}

#[cfg(unix)]
fn make_private(folder: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(folder)
}

/// Windows gives it the rights of the folder around it.
#[cfg(not(unix))]
fn make_private(folder: &Path) -> io::Result<()> {
    fs::create_dir(folder)
}

/// Moves the files of a finished restore into the profile's folder. A crash in between changes
/// nothing: the rest follows the next time, and no hub starts before that.
fn move_up(folder: &Path) -> io::Result<()> {
    let from = folder.join(FINISHED);
    let names = match names_in(&from) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        names => names?,
    };
    if names.is_empty() {
        return Ok(());
    }
    for name in names {
        let (old, new) = (from.join(&name), folder.join(&name));
        if name == LOCK_FOLDER {
            patiently(|| fs::remove_dir_all(&old))?;
        } else if is_there(&new).is_ok_and(|there| !there) {
            patiently(|| fs::rename(&old, &new))?;
        } else {
            return Err(ErrorKind::AlreadyExists.into());
        }
    }
    flush(&from)?;
    flush(folder)
}

/// On Windows a virus scanner can hold a new file for a moment.
fn patiently(mut work: impl FnMut() -> io::Result<()>) -> io::Result<()> {
    for _ in 1..TRIES {
        match work() {
            Err(_) if cfg!(windows) => thread::sleep(PAUSE),
            done => return done,
        }
    }
    work()
}

// Windows can't flush a folder. There the file system's journal keeps the names.
fn flush(folder: &Path) -> io::Result<()> {
    if cfg!(unix) {
        fs::File::open(folder)?.sync_all()?;
    }
    Ok(())
}
