//! One run of the bundled hub: which files it starts from, what it can see and its streams.

use std::env::consts::EXE_SUFFIX;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, BufRead, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use draftyak_native_profile_resource::{ContainedChild, ContainedCommand};

pub mod wire;

use wire::{ControlFrame, HubFrame, StartFrame, read_frame};

const MAX_LOG_LINE_BYTES: u64 = 4096;
const MAX_CODE_BYTES: usize = 64;
/// The hub says these at its start and goes on. So they are never why it ended.
const REMARKS: [&[u8]; 3] = [
    b"FIRST_RUN_RESTARTED",
    b"RECOVERY_CODE_IGNORED",
    b"TEMPORAL_MISSING",
];
/// As [`REMARKS`], for a control channel that didn't open.
const CONTROL_REMARKS: &[u8] = b"CONTROL_";
/// A hub that gives up says why and is gone within its own ten seconds. What it said longer ago was
/// a remark too, such as an error of a service that it runs.
const GONE_WITHIN: Duration = Duration::from_secs(12);
const CODE_WITHIN: Duration = Duration::from_secs(1);
const DATA_DIRECTORY: &str = "DRAFTYAK_DATA_DIR";
/// The hub's store in the data directory, and what SQLite has yet to write into it.
const STORE_FILES: [&str; 2] = ["draftyak.db", "draftyak.db-wal"];
/// The installers put the hub into a folder of this name.
pub(crate) const RUNTIME_FOLDER: &str = "hub-runtime";
// Everything else stays out, above all PATH and the NODE_* variables.
const KEPT_VARIABLES: [&str; 15] = [
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "HOME",
    "TMPDIR",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "LANG",
    "LC_ALL",
    "TZ",
];

/// The checked command for the hub of one profile.
pub struct HubLaunch {
    command: ContainedCommand,
    data_directory: PathBuf,
}

impl HubLaunch {
    /// The hub that is installed with the app: `hub-runtime/` in the app's resource directory holds
    /// Node and `hub/hub.mjs`. `variables` is the app's own environment.
    pub fn bundled(
        resources: &Path,
        data_directory: &Path,
        variables: impl IntoIterator<Item = (OsString, OsString)>,
    ) -> io::Result<Self> {
        let runtime = real_path(resources)?.join(RUNTIME_FOLDER);
        let node = runtime.join(format!("node{EXE_SUFFIX}"));
        let entry = runtime.join("hub").join("hub.mjs");
        let launch = Self::new(&node, &entry, data_directory, variables)?;
        // Below the resource directory a link could lead to another program or script.
        let ContainedCommand {
            program, arguments, ..
        } = &launch.command;
        let entry_is_plain = arguments.last().is_some_and(|last| *last == entry);
        if *program == node && entry_is_plain {
            Ok(launch)
        } else {
            Err(ErrorKind::PermissionDenied.into())
        }
    }

    pub fn new(
        node: &Path,
        entry: &Path,
        data_directory: &Path,
        variables: impl IntoIterator<Item = (OsString, OsString)>,
    ) -> io::Result<Self> {
        if !data_directory.is_absolute() {
            return Err(ErrorKind::InvalidInput.into());
        }
        let data_directory = real_path(data_directory)?;
        let program = real_file(node)?;
        let entry = real_file(entry)?;
        let directory = entry.parent().ok_or(ErrorKind::InvalidInput)?.to_owned();
        Ok(Self {
            command: ContainedCommand {
                program,
                arguments: vec!["--disable-sigusr1".into(), entry.into()],
                environment: scrubbed(variables, &data_directory),
                directory,
            },
            data_directory,
        })
    }

    /// How much the hub reads when it opens its store. Before the first start that is nothing.
    pub(crate) fn store_bytes(&self) -> u64 {
        let size =
            |name: &str| fs::metadata(self.data_directory.join(name)).map_or(0, |file| file.len());
        STORE_FILES.into_iter().map(size).sum()
    }
}

/// Whether the hub takes an entry of its data folder for its own: the database, or what the hub
/// only makes beside one (`HUB_STATE` in `apps/hub/src/lifecycle/session.ts`). Its lock folder and
/// what the app keeps there say nothing about a hub.
pub(crate) fn is_hub_file(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_lowercase();
    let database = ["-wal", "-shm", "-journal"]
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix))
        .unwrap_or(&name);
    let extension = |database: &str| {
        let inner = database.strip_prefix("ext-")?.strip_suffix(".db")?;
        (!inner.is_empty()).then_some(())
    };
    let backup = |prefix| {
        name.strip_prefix(prefix)
            .is_some_and(|rest| !rest.is_empty())
    };
    matches!(
        name.as_str(),
        "snapshots" | "mk.recovery" | "plugins" | "plugin-data"
    ) || database == "draftyak.db"
        || extension(database).is_some()
        || backup(".backup-image-")
        || backup(".backup-delivery-")
}

fn scrubbed(
    variables: impl IntoIterator<Item = (OsString, OsString)>,
    data_directory: &Path,
) -> Vec<(OsString, OsString)> {
    let kept = |name: &OsStr| {
        KEPT_VARIABLES.iter().any(|kept| {
            if cfg!(windows) {
                name.eq_ignore_ascii_case(kept)
            } else {
                name == *kept
            }
        })
    };
    variables
        .into_iter()
        .filter(|(name, _)| kept(name))
        .chain([(DATA_DIRECTORY.into(), data_directory.into())])
        .collect()
}

fn real_file(path: &Path) -> io::Result<PathBuf> {
    let real = real_path(path)?;
    if fs::metadata(&real)?.is_file() {
        Ok(real)
    } else {
        Err(ErrorKind::InvalidInput.into())
    }
}

// Node resolves its entry the same way, and its permission checks compare real paths.
fn real_path(path: &Path) -> io::Result<PathBuf> {
    let real = fs::canonicalize(path)?;
    if !cfg!(windows) {
        return Ok(real);
    }
    // Node doesn't take the verbatim form as an entry.
    let text = real.to_str().ok_or(ErrorKind::InvalidInput)?;
    match text.strip_prefix(r"\\?\") {
        Some(drive) if drive.as_bytes().get(1) == Some(&b':') => Ok(drive.into()),
        _ => Err(ErrorKind::Unsupported.into()),
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum HubEvent {
    Frame(HubFrame),
    /// The hub closed its output or wrote something that isn't a frame.
    Lost,
}

/// A started hub. Its streams are served by threads of their own, so nothing here waits for it.
pub struct HubProcess {
    child: ContainedChild,
    control: mpsc::Sender<ControlFrame>,
    code: mpsc::Receiver<Option<String>>,
}

impl HubProcess {
    /// Starts the hub and hands it the start frame. On Linux the calling thread has to outlive the
    /// hub.
    pub fn start(
        launch: &HubLaunch,
        start: StartFrame,
        on_event: impl Fn(HubEvent) + Send + 'static,
    ) -> io::Result<Self> {
        let mut child = ContainedChild::spawn(&launch.command)?;
        let (Some(mut stdin), Some(mut stdout), Some(stderr)) =
            (child.take_stdin(), child.take_stdout(), child.take_stderr())
        else {
            return Err(ErrorKind::BrokenPipe.into());
        };
        let (control, frames) = mpsc::channel::<ControlFrame>();
        // Each thread ends with its stream: ending the child closes the other side of all three.
        serve("hub-input", move || {
            let mut written = start.write_to(&mut stdin);
            drop(start);
            while written.is_ok() {
                let Ok(frame) = frames.recv() else { return };
                written = frame.write_to(&mut stdin);
            }
        })?;
        serve("hub-output", move || {
            while let Ok(frame) = read_frame(&mut stdout) {
                on_event(HubEvent::Frame(frame));
            }
            on_event(HubEvent::Lost);
        })?;
        let (last_code, code) = mpsc::channel();
        serve("hub-log", move || {
            let _ = last_code.send(read_code(stderr, Instant::now));
        })?;
        Ok(Self {
            child,
            control,
            code,
        })
    }

    pub fn send(&self, frame: ControlFrame) {
        // The thread that takes this is gone only when the hub closed its input.
        let _ = self.control.send(frame);
    }

    /// The hub's exit status, or `None` while it runs.
    pub fn poll_exit(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.poll_exit()
    }

    /// Ends the hub and everything it started, and waits until all of it is gone.
    pub fn end(&mut self, within: Duration) -> io::Result<ExitStatus> {
        self.child.end(within)
    }

    /// The code that an ended hub gave as the reason.
    pub fn code(&self) -> Option<String> {
        self.code.recv_timeout(CODE_WITHIN).ok().flatten()
    }
}

/// Reads the hub's log to its end and returns the code of the last `hub: <CODE>` line, unless the
/// hub went on after it. Everything else in the log is dropped here.
fn read_code(log: impl Read, now: impl Fn() -> Instant) -> Option<String> {
    let mut log = BufReader::new(log);
    let mut last: Option<(String, Instant)> = None;
    let mut line = Vec::new();
    loop {
        line.clear();
        let mut bounded = (&mut log).take(MAX_LOG_LINE_BYTES);
        if !bounded
            .read_until(b'\n', &mut line)
            .is_ok_and(|read| read > 0)
        {
            let (code, said) = last?;
            return (now().duration_since(said) <= GONE_WITHIN).then_some(code);
        }
        if let Some(code) = line.trim_ascii_end().strip_prefix(b"hub: ") {
            let known = |byte: &u8| byte.is_ascii_uppercase() || b"_0123456789".contains(byte);
            if (1..=MAX_CODE_BYTES).contains(&code.len())
                && code.iter().all(known)
                && !REMARKS.contains(&code)
                && !code.starts_with(CONTROL_REMARKS)
                && let Ok(code) = String::from_utf8(code.to_vec())
            {
                last = Some((code, now()));
            }
        }
    }
}

fn serve(name: &str, work: impl FnOnce() + Send + 'static) -> io::Result<()> {
    thread::Builder::new()
        .name(name.into())
        .spawn(work)
        .map(drop)
}

#[cfg(test)]
#[path = "hub_child/tests.rs"]
mod tests;
