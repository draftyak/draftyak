//! The recovery code. It is drawn before the hub's first start and goes along with every start
//! until the hub can have an owner. The approval window shows it once the PIN is set and later on
//! request, and it is deleted here as soon as its owner has typed two of its groups back.

use std::{
    ffi::{OsStr, OsString},
    fs,
    hash::{BuildHasher, RandomState},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use draftyak_transport::key_store::{
    NativeRecoveryCodeStore, RecoveryCode, RecoveryStage, StoreError,
};
use zeroize::Zeroizing;

use super::{blocking, done::Done, lost_code::LostCodePanel, rename};
use crate::approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Tone, Work};
use crate::master_key::{RecoveryForStart, is_hub_file};
use crate::restore::Restores;

/// What the hub makes from the code, as `mk.recovery` in the profile's folder.
const HUB_FILE: &str = "mk.recovery";
const HUB_FILE_BYTES: u64 = 94;
/// The hub's name for the unused database of a first start that was cut off
/// (`apps/hub/src/lifecycle/first-run.ts`).
const UNFINISHED: &str = "draftyak.db.unfinished";
/// The folder that takes the files of an old hub, until all of them are in it.
const MOVING: &str = "replaced-hub-unfinished";
const PROFILE_LOST: &str = "DESKTOP_PROFILE_UNAVAILABLE";
const FOLDER_UNREADABLE: &str = "HUB_FOLDER_UNREADABLE";
const NOT_CLEARED: &str = "HUB_FOLDER_NOT_CLEARED";
const GONE: &str = "This computer doesn't have the recovery code of your hub, so it can't show it. Without that code, nobody can open a backup of this hub.";

/// Whether the hub that runs now may get an owner.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Binding {
    /// It took the code that is kept here.
    Bound,
    /// It has to start once more, because it holds no code or one that isn't kept here.
    StartAgain,
    /// It has an owner already.
    Owned,
}

/// What is kept of the code once the hub has its owner.
enum Kept {
    Nothing,
    /// Its owner hasn't confirmed it yet.
    Code(RecoveryCode),
    /// Nobody can read it any more.
    Damaged,
}

/// What the next hub start does, or what the last one did.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Plan {
    /// The next one carries the kept code, if there is one.
    Usual,
    /// The last one carried it. A hub without an owner made its file from it before it was ready.
    Carried,
    /// The next one carries a code that is kept nowhere. A hub without an owner refuses to start
    /// with that, and one with an owner opens.
    Ask,
    /// The last one asked that way, so a hub that runs has an owner.
    Asked,
    /// The next one puts the hub's files aside first.
    NewHub,
}

/// The code for every start of the profile's hub. One that came from a backup has the code of that
/// backup. Until it has its PIN, it wouldn't start with the code of an earlier hub.
pub fn for_every_start(keeper: Arc<RecoveryKeeper>, restores: Arc<Restores>) -> RecoveryForStart {
    Box::new(move |hub_there| {
        if restores.waits_for_pin() {
            return Ok(None);
        }
        keeper.code_for_start(hub_there)
    })
}

/// Keeps the code in the profile's credential store. Every call can wait for the system.
pub struct RecoveryKeeper {
    store: Box<dyn Fn() -> Result<NativeRecoveryCodeStore, StoreError> + Send + Sync>,
    folder: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    plan: Mutex<Plan>,
}

impl RecoveryKeeper {
    /// `folder` gives the profile's data folder for as long as this app holds it.
    pub fn new(
        store: impl Fn() -> Result<NativeRecoveryCodeStore, StoreError> + Send + Sync + 'static,
        folder: impl Fn() -> Option<PathBuf> + Send + Sync + 'static,
    ) -> Self {
        Self {
            store: Box::new(store),
            folder: Box::new(folder),
            plan: Mutex::new(Plan::Usual),
        }
    }

    /// The code for the frame of one hub start. `hub_there` says whether the data folder holds a hub
    /// already. After an error the hub must not start, because it takes a code only while it has no
    /// owner.
    pub fn code_for_start(
        &self,
        hub_there: bool,
    ) -> Result<Option<Zeroizing<[u8; 20]>>, &'static str> {
        let plan = std::mem::replace(&mut *self.plan(), Plan::Usual);
        let store = self.store()?;
        if let Some(folder) = (self.folder)() {
            end_move(&folder).map_err(|_| NOT_CLEARED)?;
        }
        if plan == Plan::NewHub {
            self.put_aside(|name| is_hub_file(name) || is_unfinished(name))?;
            store.forget().map_err(StoreError::code)?;
        } else if !hub_there {
            // What an earlier start left may need a key that is gone. That only matters if this
            // start is cut off too, so a failure stops nothing.
            let _ = self.put_aside(is_unfinished);
        }
        let (code, last) = if hub_there && plan != Plan::NewHub {
            match store.load() {
                Ok(kept) if kept.stage == RecoveryStage::Offered => (kept.code, Plan::Carried),
                Err(StoreError::Missing | StoreError::Corrupt)
                    if matches!(plan, Plan::Ask | Plan::Asked) && self.hub_has_code()? =>
                {
                    let unknown = RecoveryCode::random().map_err(StoreError::code)?;
                    (unknown, Plan::Asked)
                }
                // A missing code must not keep a hub from starting that took it long ago.
                Ok(_) | Err(StoreError::Missing | StoreError::Corrupt) => return Ok(None),
                Err(error) => return Err(error.code()),
            }
        } else {
            (store.offer().map_err(StoreError::code)?, Plan::Carried)
        };
        let mut next = self.plan();
        // What a panel asked for meanwhile counts for the next start.
        if *next == Plan::Usual {
            *next = last;
        }
        Ok(Some(Zeroizing::new(*code.bytes())))
    }

    /// The hub must not get an owner before it took a code that can still be shown. Otherwise
    /// nobody could ever open a backup of it. This also prepares its next start, if it needs one.
    pub(super) fn binding(&self) -> Result<Binding, &'static str> {
        let store = self.store()?;
        if !self.hub_has_code()? {
            if *self.plan() == Plan::Carried {
                // Another start wouldn't change that: only a hub with an owner ignores its code.
                return Ok(Binding::Owned);
            }
            store.offer().map_err(StoreError::code)?;
            return Ok(Binding::StartAgain);
        }
        match store.load() {
            Ok(_) => Ok(Binding::Bound),
            Err(StoreError::Missing | StoreError::Corrupt) => {
                let mut plan = self.plan();
                if *plan == Plan::Asked {
                    return Ok(Binding::Owned);
                }
                *plan = Plan::Ask;
                Ok(Binding::StartAgain)
            }
            Err(error) => Err(error.code()),
        }
    }

    /// Lets the next start begin with a new hub and a new code. Only for a hub that refused the
    /// code of its start, which it does only while it has no owner.
    pub(super) fn begin_anew(&self) {
        *self.plan() = Plan::NewHub;
    }

    /// From here on the hub may have an owner, so no later start carries the code. Tells whether
    /// that was so before.
    pub(super) fn settle(&self) -> Result<bool, &'static str> {
        let store = self.store()?;
        let before = store.load().map_err(StoreError::code)?.stage;
        store.settle().map_err(StoreError::code)?;
        Ok(before == RecoveryStage::Settled)
    }

    /// What waits for the hub's owner. A code that is still offered is none: the hub never got a PIN
    /// from here, so it has its owner from elsewhere and ignores every code.
    fn waiting(&self) -> Result<Kept, &'static str> {
        match self.store()?.load() {
            Ok(kept) if kept.stage == RecoveryStage::Settled && self.hub_has_code()? => {
                Ok(Kept::Code(kept.code))
            }
            Ok(_) | Err(StoreError::Missing) => Ok(Kept::Nothing),
            Err(StoreError::Corrupt) => Ok(Kept::Damaged),
            Err(error) => Err(error.code()),
        }
    }

    pub(super) fn forget(&self) -> Result<(), &'static str> {
        self.store()?.forget().map_err(StoreError::code)
    }

    fn store(&self) -> Result<NativeRecoveryCodeStore, &'static str> {
        (self.store)().map_err(StoreError::code)
    }

    fn plan(&self) -> MutexGuard<'_, Plan> {
        self.plan.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn put_aside(&self, goes: impl Fn(&OsStr) -> bool) -> Result<(), &'static str> {
        let folder = (self.folder)().ok_or(PROFILE_LOST)?;
        move_aside(&folder, goes).map_err(|_| NOT_CLEARED)
    }

    fn hub_has_code(&self) -> Result<bool, &'static str> {
        let folder = (self.folder)().ok_or(PROFILE_LOST)?;
        match fs::symlink_metadata(folder.join(HUB_FILE)) {
            Ok(found) => Ok(found.file_type().is_file() && found.len() == HUB_FILE_BYTES),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err(FOLDER_UNREADABLE),
        }
    }
}

fn names(folder: &Path, wanted: impl Fn(&OsStr) -> bool) -> io::Result<Vec<OsString>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(folder)? {
        let name = entry?.file_name();
        if wanted(&name) {
            names.push(name);
        }
    }
    Ok(names)
}

/// Ends a move that was cut off, so that no hub starts with only some of its files. What is left of
/// the old one gets the others back and says again what is wrong with it. If nothing is left, or
/// something took their place, the move is complete.
fn end_move(folder: &Path) -> io::Result<()> {
    let moved = match names(&folder.join(MOVING), |_| true) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        moved => moved?,
    };
    let taken = moved.iter().any(|name| folder.join(name).exists());
    if taken || names(folder, is_hub_file)?.is_empty() {
        number(folder)
    } else {
        move_back(folder)
    }
}

fn move_back(folder: &Path) -> io::Result<()> {
    let place = folder.join(MOVING);
    for name in names(&place, |_| true)? {
        rename(&place.join(&name), &folder.join(name))?;
    }
    fs::remove_dir(place)
}

/// Gives the folder of a complete move its own name, under which it stays.
fn number(folder: &Path) -> io::Result<()> {
    let mut places = (1..=100).map(|number| folder.join(format!("replaced-hub-{number}")));
    let free = places.find(|place| !place.exists());
    rename(
        &folder.join(MOVING),
        &free.ok_or(io::ErrorKind::AlreadyExists)?,
    )
}

/// Moves what `goes` names into a new folder beside it and deletes nothing. If one file can't move,
/// all stay: a hub that lost only some of them no longer says what is wrong with it.
fn move_aside(folder: &Path, goes: impl Fn(&OsStr) -> bool) -> io::Result<()> {
    let names = names(folder, goes)?;
    if names.is_empty() {
        return Ok(());
    }
    let place = folder.join(MOVING);
    fs::create_dir(&place)?;
    let moved = names
        .iter()
        .try_for_each(|name| rename(&folder.join(name), &place.join(name)))
        .and_then(|()| number(folder));
    if moved.is_err() {
        let _ = move_back(folder);
    }
    moved
}

/// With the side files of a database, because the hub opens it once more before it replaces it.
fn is_unfinished(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_lowercase();
    name.strip_prefix(UNFINISHED)
        .is_some_and(|rest| matches!(rest, "" | "-wal" | "-shm" | "-journal"))
}

const ASK: &str = "ask";
const SHOW: &str = "show";
const CHECK: &str = "check";
const READ: &str = "read";
const LATER: &str = "later";
const TYPED: [&str; 2] = ["first", "second"];
const GROUPS: [&str; 8] = [
    "Group 1", "Group 2", "Group 3", "Group 4", "Group 5", "Group 6", "Group 7", "Group 8",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum View {
    /// The panel came by itself, so nothing of the code is on the screen until its owner asks.
    Waiting,
    Code,
    /// Two groups are asked back.
    Question,
}

/// Shows the code and asks two groups back before it counts as written down. Closed early, it comes
/// back with the same code.
pub struct RecoveryPanel {
    keeper: Arc<RecoveryKeeper>,
    /// Or why it couldn't be read.
    code: Result<RecoveryCode, &'static str>,
    view: View,
    /// The groups to type back.
    question: [usize; 2],
    notes: Vec<&'static str>,
    problem: Option<String>,
}

/// What follows the PIN: the code, or the end with a word about why there is none to show.
pub(super) async fn after_pin(
    keeper: &Arc<RecoveryKeeper>,
    mut notes: Vec<&'static str>,
) -> Box<dyn Panel> {
    let code = match read(keeper).await {
        Ok(Kept::Code(code)) => Ok(code),
        Err(code) => Err(code),
        Ok(kept) => {
            if let Kept::Damaged = kept {
                // An entry that stays is told once more at the next start.
                let _ = forget(keeper).await;
            }
            notes.push(GONE);
            return Box::new(Done::new(notes));
        }
    };
    Box::new(RecoveryPanel::new(keeper, code, View::Code, notes))
}

/// What a later start says about a code that its owner hasn't confirmed.
pub(super) async fn unconfirmed(keeper: &Arc<RecoveryKeeper>) -> Option<Box<dyn Panel>> {
    let code = match read(keeper).await {
        Ok(Kept::Nothing) => return None,
        Ok(Kept::Damaged) => return Some(Box::new(LostCodePanel::new(keeper.clone()))),
        Ok(Kept::Code(code)) => Ok(code),
        Err(code) => Err(code),
    };
    let panel = RecoveryPanel::new(keeper, code, View::Waiting, Vec::new());
    Some(Box::new(panel))
}

async fn read(keeper: &Arc<RecoveryKeeper>) -> Result<Kept, &'static str> {
    let keeper = keeper.clone();
    blocking(move || keeper.waiting()).await
}

pub(super) async fn forget(keeper: &Arc<RecoveryKeeper>) -> Result<(), &'static str> {
    let keeper = keeper.clone();
    blocking(move || keeper.forget()).await
}

/// Two different groups, in the order they are read. They must say nothing about the code, so the
/// hasher's own random keys pick them.
fn question() -> [usize; 2] {
    let random = RandomState::new().hash_one(());
    let first = random % 8;
    let second = (first + 1 + random / 8 % 7) % 8;
    [first.min(second) as usize, first.max(second) as usize]
}

impl RecoveryPanel {
    fn new(
        keeper: &Arc<RecoveryKeeper>,
        code: Result<RecoveryCode, &'static str>,
        view: View,
        notes: Vec<&'static str>,
    ) -> Self {
        Self {
            keeper: keeper.clone(),
            code,
            view,
            question: question(),
            notes,
            problem: None,
        }
    }

    async fn confirm(&mut self, press: &Press) -> Next {
        let Ok(code) = &self.code else {
            return Next::Again;
        };
        let groups = code.groups();
        let right = self.question.into_iter().zip(TYPED).all(|(group, name)| {
            let typed = press.typed.get(name);
            typed.is_some_and(|typed| typed.trim().eq_ignore_ascii_case(&groups[group]))
        });
        if !right {
            self.problem = Some(
                "That isn't what the code says. Look at your note, or show the code again.".into(),
            );
            return Next::Again;
        }
        match forget(&self.keeper).await {
            Ok(()) => self.end(),
            Err(code) => {
                self.problem = Some(format!(
                    "Both groups are right, but this computer's password store didn't let go of its copy ({code}). Check that it is unlocked, then try again."
                ));
                Next::Again
            }
        }
    }

    async fn read_again(&mut self) -> Next {
        self.code = match read(&self.keeper).await {
            Ok(Kept::Code(code)) => Ok(code),
            Err(code) => Err(code),
            Ok(Kept::Damaged) => {
                return Next::Open(Box::new(LostCodePanel::new(self.keeper.clone())));
            }
            Ok(Kept::Nothing) => return self.end(),
        };
        Next::Again
    }

    fn end(&mut self) -> Next {
        Next::Open(Box::new(Done::new(std::mem::take(&mut self.notes))))
    }
}

fn button(action: &'static str, label: &'static str, style: Style) -> Button {
    Button {
        action,
        label,
        style,
        enabled: true,
    }
}

fn text(text: impl Into<String>) -> Block {
    Block::Text { text: text.into() }
}

impl Panel for RecoveryPanel {
    fn form(&self) -> Form {
        let notes = self.notes.iter().map(|note| Block::Notice {
            tone: Tone::Info,
            text: (*note).into(),
        });
        let later = button(LATER, "Later", Style::Plain);
        let (title, blocks, buttons) = match (&self.code, self.view) {
            (Err(code), _) => (
                "Your recovery code",
                notes
                    .chain([text(format!(
                        "Your PIN is set. Your recovery code still waits for you, but this computer's password store didn't give it out ({code}). Check that the store is unlocked, then try again."
                    ))])
                    .collect(),
                vec![button(READ, "Try again", Style::Main), later],
            ),
            (Ok(_), View::Waiting) => (
                "Your recovery code still waits for you",
                vec![
                    text(
                        "You haven't confirmed yet that you wrote it down. If this computer is lost or breaks, a backup of your hub opens only with this code.",
                    ),
                    text(
                        "Have paper ready, and show the code only while nobody else can see your screen.",
                    ),
                ],
                vec![button(SHOW, "Show the code", Style::Main), later],
            ),
            (Ok(code), View::Code) => (
                "Your recovery code",
                notes
                    .chain([
                        text(
                            "Write this code on paper and keep it in a safe place away from this computer. If this computer is lost or breaks, a backup of your hub opens only with this code.",
                        ),
                        Block::Code {
                            label: "Recovery code",
                            groups: code.groups().iter().map(|group| group.to_string()).collect(),
                        },
                        Block::Notice {
                            tone: Tone::Warning,
                            text: "Anyone who has this code and one of your backups can read your mail. Once you have confirmed it, DraftYak can't show it again.".into(),
                        },
                    ])
                    .collect(),
                vec![button(ASK, "I wrote it down", Style::Main), later],
            ),
            (Ok(_), View::Question) => {
                let mut blocks = vec![text(
                    "Type these two groups from your note, so that you know it is right.",
                )];
                let asked = self.question.into_iter().zip(TYPED);
                blocks.extend(asked.map(|(group, name)| Block::Entry {
                    name,
                    label: GROUPS[group],
                    hint: None,
                    max: 4,
                }));
                (
                    "Check your note",
                    blocks,
                    vec![
                        button(CHECK, "Confirm", Style::Main),
                        button(SHOW, "Show the code again", Style::Plain),
                        later,
                    ],
                )
            }
        };
        Form {
            title,
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match (press.action.as_str(), self.code.is_ok(), self.view) {
                (LATER, ..) => return Next::Close,
                (READ, false, _) => return self.read_again().await,
                (ASK, true, View::Code) => {
                    let last = self.question;
                    while self.question == last {
                        self.question = question();
                    }
                    self.view = View::Question;
                }
                (SHOW, true, View::Waiting | View::Question) => self.view = View::Code,
                (CHECK, true, View::Question) => return self.confirm(&press).await,
                _ => {}
            }
            Next::Again
        })
    }
}

#[cfg(test)]
mod tests;
