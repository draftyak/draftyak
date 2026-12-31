//! "Back up now": fetches the backup that the hub made for this device and saves it where its user
//! wants it. The file gets its name only once all of it was checked, it takes the place of no other
//! file, and what goes wrong leaves nothing behind. Its path and the system's own words about it
//! stay in here.

mod file;
#[cfg(any(feature = "desktop", test))]
pub mod native;
pub mod record;

use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};

use draftyak_protocol::{
    device_api::backup::{check_backup_file, check_backup_part},
    jcs,
    sign::base64url_decode,
};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use file::Draft;
pub use file::{Output, private_file};

/// How often a hub that is making the file is asked for it.
const LOOK: Duration = Duration::from_secs(2);
const FIRST_PAUSE: Duration = Duration::from_secs(1);
const LONGEST_PAUSE: Duration = Duration::from_secs(16);
/// The hub makes no backup for longer than this, and without word from its device it keeps none
/// longer.
const PATIENCE: Duration = Duration::from_secs(3_600);
const EXTENSION: &str = "dyb";

/// Why no backup was saved, or why its user has to choose another place.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// The user called it off, or the app ends.
    Stopped,
    /// The user closed the dialog.
    NoPlace,
    /// The system shows no dialog, or the main window isn't there to show it.
    NoDialog,
    /// Something of that name is there already.
    NameTaken,
    NoSpace,
    NotWritable,
    /// The hub couldn't make the backup.
    NotMade,
    /// The hub doesn't have it any more.
    Gone,
    /// This device may not have it any more.
    Forbidden,
    /// What arrived isn't what the hub made.
    Damaged,
    /// The hub gave no answer for too long.
    Silent,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Stopped => "BACKUP_STOPPED",
            Self::NoPlace => "BACKUP_NO_PLACE",
            Self::NoDialog => "BACKUP_NO_DIALOG",
            Self::NameTaken => "BACKUP_NAME_TAKEN",
            Self::NoSpace => "BACKUP_NO_SPACE",
            Self::NotWritable => "BACKUP_NOT_WRITABLE",
            Self::NotMade => "BACKUP_NOT_MADE",
            Self::Gone => "BACKUP_GONE",
            Self::Forbidden => "BACKUP_FORBIDDEN",
            Self::Damaged => "BACKUP_DAMAGED",
            Self::Silent => "BACKUP_HUB_SILENT",
        }
    }
}

/// How far a backup is. `silent` says that the hub gave no answer and is asked again.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    /// The hub makes the file.
    Making {
        silent: bool,
    },
    /// The system asks where to save it.
    Choosing,
    /// It waits at the hub until its user chooses again.
    Waiting(Refusal),
    Saving {
        percent: u8,
        silent: bool,
    },
    Saved,
}

/// All that the main window's page learns about backups.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct Snapshot {
    pub step: &'static str,
    pub percent: Option<u8>,
    pub silent: bool,
    /// How the last backup ended, or why its user has to choose again.
    pub code: Option<&'static str>,
    /// When this computer last saved a backup of its hub, in milliseconds since 1970.
    pub last: Option<i64>,
}

/// What a backup needs from the app around it. Every wait ends early once it was called off.
pub trait Around {
    /// Sends one request of the device contract once. Gives its checked answer or a fixed code.
    fn ask(
        &self,
        route: &'static str,
        id: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<Zeroizing<Vec<u8>>, &'static str>;
    /// Asks for the file's place and offers `name`. Fails with [`Refusal::NoPlace`] or
    /// [`Refusal::NoDialog`].
    fn choose(&self, name: &str) -> Result<PathBuf, Refusal>;
    /// Waits until the user wants to choose again. False once `within` is over.
    fn again(&self, within: Duration) -> bool;
    fn pause(&self, time: Duration);
    /// Whether it was called off.
    fn stopped(&self) -> bool;
    fn tell(&self, step: Step);
    /// Makes the new file that the parts are written to.
    fn create(&self, path: &Path) -> io::Result<Box<dyn Output>> {
        private_file(path)
    }
    /// Gives a finished file its final name in the same folder, in one step. A name that is taken
    /// is an [`io::ErrorKind::AlreadyExists`] error, whatever has it.
    fn place(&self, from: &Path, to: &Path) -> io::Result<()>;
}

/// `DraftYak backup 2026-12-28 16-41.dyb`. The time keeps the second backup of a day apart, without
/// the colon that some systems refuse.
pub fn suggested_name(now: &jiff::Zoned) -> String {
    let stamp = now.strftime("%Y-%m-%d %H-%M");
    format!("DraftYak backup {stamp}.{EXTENSION}")
}

/// Follows the approved `operation` until its file is saved. `around` hears [`Step::Saved`] as soon
/// as that is certain, and only then may the hub delete its own copy.
pub fn run(around: &dyn Around, operation: &str, device: &str, name: &str) -> Result<(), Refusal> {
    let hub = Hub {
        around,
        operation,
        device,
    };
    around.tell(Step::Making { silent: false });
    let mut file = hub.file(Refusal::NotMade)?;
    let mut draft = loop {
        around.tell(Step::Choosing);
        let place = around.choose(name);
        let why = match place.and_then(|chosen| Draft::beside(around, &chosen)) {
            Ok(draft) => break draft,
            Err(why) => why,
        };
        hub.goes_on()?;
        loop {
            around.tell(Step::Waiting(why));
            let again = around.again(file.remaining.max(LOOK));
            hub.goes_on()?;
            // The hub's hour stands still while its computer sleeps, so only the hub can say that
            // it is over.
            file = hub.file(Refusal::Gone)?;
            if again {
                break;
            }
        }
    };
    let mut digest = Sha256::new();
    let mut saved = 0;
    while saved < file.length {
        around.tell(file.saving(saved, false));
        let part = hub.part(&file, saved)?;
        digest.update(&part);
        draft.write(&part)?;
        saved += part.len() as u64;
    }
    let digest = digest.finalize();
    let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    if digest != file.sha256 {
        return Err(Refusal::Damaged);
    }
    hub.goes_on()?;
    draft.keep(around, file.length)?;
    around.tell(Step::Saved);
    // The hub deletes its copy now. Without this it does so within the hour.
    let _ = around.ask("backup-part", None, Some(&hub.request(saved).1));
    Ok(())
}

/// The finished file at the hub.
struct File {
    answer: Value,
    length: u64,
    sha256: String,
    remaining: Duration,
}

impl File {
    fn saving(&self, saved: u64, silent: bool) -> Step {
        let percent = u128::from(saved) * 100 / u128::from(self.length.max(1));
        Step::Saving {
            percent: u8::try_from(percent).unwrap_or(100),
            silent,
        }
    }
}

struct Hub<'a> {
    around: &'a dyn Around,
    operation: &'a str,
    device: &'a str,
}

impl Hub<'_> {
    fn goes_on(&self) -> Result<(), Refusal> {
        if self.around.stopped() {
            Err(Refusal::Stopped)
        } else {
            Ok(())
        }
    }

    /// Waits until the hub has made the file. `missing` is what it means that the hub knows none.
    fn file(&self, missing: Refusal) -> Result<File, Refusal> {
        let context = json!({"operation": self.operation, "device": self.device});
        let mut waited = Duration::ZERO;
        loop {
            let step = |silent| Step::Making { silent };
            let answer = self.ask("backup-file", Some(self.operation), None, missing, &step)?;
            let answer = jcs::parse_strict(&answer).map_err(|_| Refusal::Damaged)?;
            if !check_backup_file(&answer, &context) {
                return Err(Refusal::Damaged);
            }
            if let (Some(length), Some(sha256), Some(remaining)) = (
                answer["byteLength"].as_u64(),
                answer["sha256"].as_str(),
                answer["remainingMs"].as_u64(),
            ) {
                return Ok(File {
                    length,
                    sha256: sha256.to_owned(),
                    remaining: Duration::from_millis(remaining),
                    answer,
                });
            }
            if waited >= PATIENCE {
                return Err(missing);
            }
            self.around.pause(LOOK);
            waited += LOOK;
        }
    }

    fn request(&self, offset: u64) -> (Value, Vec<u8>) {
        let request = json!({"id": self.operation, "offset": offset});
        let body = request.to_string().into_bytes();
        (request, body)
    }

    /// The bytes that begin at `offset`. The hub gives the same ones until the next are asked for,
    /// so asking again after a lost answer is safe.
    fn part(&self, file: &File, offset: u64) -> Result<Vec<u8>, Refusal> {
        let (request, body) = self.request(offset);
        let step = |silent| file.saving(offset, silent);
        let answer = self.ask("backup-part", None, Some(&body), Refusal::Gone, &step)?;
        let part = jcs::parse_strict(&answer).map_err(|_| Refusal::Damaged)?;
        if !check_backup_part(&part, &request, &file.answer) {
            return Err(Refusal::Damaged);
        }
        part["data"]
            .as_str()
            .and_then(base64url_decode)
            .ok_or(Refusal::Damaged)
    }

    /// Asks until the hub answers.
    fn ask(
        &self,
        route: &'static str,
        id: Option<&str>,
        body: Option<&[u8]>,
        missing: Refusal,
        step: &dyn Fn(bool) -> Step,
    ) -> Result<Zeroizing<Vec<u8>>, Refusal> {
        let (mut pause, mut silence) = (FIRST_PAUSE, Duration::ZERO);
        loop {
            self.goes_on()?;
            let answered = self.around.ask(route, id, body);
            self.goes_on()?;
            match answered {
                Ok(answer) => {
                    if !silence.is_zero() {
                        self.around.tell(step(false));
                    }
                    return Ok(answer);
                }
                Err(code) => meaning(code, missing).map_or(Ok(()), Err)?,
            }
            if silence >= PATIENCE {
                return Err(Refusal::Silent);
            }
            self.around.tell(step(true));
            self.around.pause(pause);
            silence += pause;
            pause = LONGEST_PAUSE.min(pause * 2);
        }
    }
}

/// What a question without an answer means for the backup. `None`: the same one may be answered
/// later.
fn meaning(code: &str, missing: Refusal) -> Option<Refusal> {
    match code {
        "HUB_ADDRESS_UNKNOWN"
        | "HUB_IDENTITY_MISMATCH"
        | "HUB_NOT_READY"
        | "HUB_TIMED_OUT"
        | "HUB_UNANSWERED"
        | "HUB_UNREACHABLE"
        | "UNAVAILABLE" => None,
        "NOT_FOUND" => Some(missing),
        "HUB_ANSWER_INVALID"
        | "HUB_REQUEST_INVALID"
        | "INVALID_REQUEST"
        | "STALE"
        | "TOO_LARGE" => Some(Refusal::Damaged),
        _ => Some(Refusal::Forbidden),
    }
}
