//! Notices that the files this app runs from were replaced, and asks for a start from the new ones.
//! The installer for Windows closes the app before it changes a file. On a Mac and on Ubuntu nobody
//! does that.

#[cfg(feature = "desktop")]
#[path = "upgrade/desktop.rs"]
pub(crate) mod desktop;

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::{self, Thread};
use std::time::{Duration, SystemTime};

use serde::Deserialize;

use crate::sidecar::{StartMaterial, StartMaterialUnavailable};

/// Why no hub starts: the app's files aren't the ones it started from, or some are missing.
pub const APP_FILES_CHANGED: &str = "APP_FILES_CHANGED";

/// Lists all other files of the installed hub. The installers put it beside them.
const INVENTORY: &str = "inventory.json";

/// The files that an update replaces.
pub struct Files {
    pub program: PathBuf,
    /// The folder with the hub.
    pub runtime: PathBuf,
}

/// What tells one release from another. Installing the same one again changes none of it.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Release {
    program_bytes: u64,
    program_changed: SystemTime,
    inventory: Vec<u8>,
}

#[derive(Deserialize)]
struct Inventory {
    files: Vec<Listed>,
}

#[derive(Deserialize)]
struct Listed {
    path: String,
    bytes: u64,
}

impl Files {
    fn release(&self) -> io::Result<Release> {
        let program = fs::symlink_metadata(&self.program)?;
        if !program.is_file() {
            return Err(ErrorKind::InvalidData.into());
        }
        Ok(Release {
            program_bytes: program.len(),
            program_changed: program.modified()?,
            inventory: fs::read(self.runtime.join(INVENTORY))?,
        })
    }

    /// Whether every file that the release lists is there in its whole length.
    fn have_all_of(&self, release: &Release) -> bool {
        let Ok(inventory) = serde_json::from_slice::<Inventory>(&release.inventory) else {
            return false;
        };
        let is_whole = |listed: &Listed| {
            let path = Path::new(&listed.path);
            path.components()
                .all(|part| matches!(part, Component::Normal(_)))
                && fs::symlink_metadata(self.runtime.join(path))
                    .is_ok_and(|file| file.is_file() && file.len() == listed.bytes)
        };
        !inventory.files.is_empty() && inventory.files.iter().all(is_whole)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Pace {
    /// From one look to the next.
    pub look: Duration,
    /// How long a new release has to stay as it is, because it may still be copied.
    pub settle: Duration,
}

impl Default for Pace {
    fn default() -> Self {
        Self {
            look: Duration::from_secs(60),
            settle: Duration::from_secs(10),
        }
    }
}

/// What the running app came from, and whether that is still there.
pub struct Upgrade {
    files: Files,
    pace: Pace,
    /// `None` for an app without an installed hub, as during development.
    own: Option<Release>,
    /// The last start of a hub was refused. Then the app starts again even from its old files.
    refused: AtomicBool,
    watcher: OnceLock<Thread>,
}

impl Upgrade {
    /// Notes the release that is there now, so this belongs to the very start of the app.
    pub fn new(files: Files, pace: Pace) -> Self {
        Self {
            own: files.release().ok(),
            files,
            pace,
            refused: AtomicBool::new(false),
            watcher: OnceLock::new(),
        }
    }

    /// Calls `restart` whenever a look finds that the app should start again. It does so until the
    /// app has ended, because a restart may have to wait.
    pub fn watch(self: &Arc<Self>, restart: impl Fn() + Send + 'static) -> io::Result<()> {
        let watched = Arc::downgrade(self);
        let pause = self.pace.look;
        let watcher = thread::Builder::new()
            .name("upgrade".into())
            .spawn(move || {
                while let Some(upgrade) = watched.upgrade() {
                    if upgrade.is_due(|| thread::sleep(upgrade.pace.settle)) {
                        restart();
                    }
                    drop(upgrade);
                    thread::park_timeout(pause);
                }
            })?;
        let _ = self.watcher.set(watcher.thread().clone());
        Ok(())
    }

    /// Whether the app should start again from what is there, also after a while.
    fn is_due(&self, wait: impl FnOnce()) -> bool {
        let found = self.replacement();
        found.is_some() && {
            wait();
            self.replacement() == found
        }
    }

    fn replacement(&self) -> Option<Release> {
        let release = self.files.release().ok()?;
        let another = self.own.as_ref() != Some(&release);
        let whole = (another || self.refused()) && self.files.have_all_of(&release);
        whole.then_some(release)
    }

    fn refused(&self) -> bool {
        self.refused.load(Ordering::Acquire)
    }

    /// Hands out this start material only while a hub would start from the app's own release.
    pub fn guard<M: StartMaterial>(
        self: &Arc<Self>,
        mut material: M,
    ) -> impl StartMaterial + use<M> {
        let upgrade = self.clone();
        move || {
            if upgrade.may_start() {
                material.start_frame()
            } else {
                Err(StartMaterialUnavailable)
            }
        }
    }

    /// The same check for a hub that is started without this material.
    pub fn check(&self) -> Result<(), &'static str> {
        if self.may_start() {
            Ok(())
        } else {
            Err(APP_FILES_CHANGED)
        }
    }

    fn may_start(&self) -> bool {
        let unchanged = match (&self.own, self.files.release()) {
            (Some(own), Ok(now)) => now == *own && self.files.have_all_of(own),
            (Some(_), Err(_)) => false,
            // A list that wasn't there when the app started came with files that weren't either.
            (None, now) => now.is_err(),
        };
        self.refused.store(!unchanged, Ordering::Release);
        if !unchanged && let Some(watcher) = self.watcher.get() {
            watcher.unpark();
        }
        unchanged
    }

    /// Why the guarded material gave nothing the last time it was asked, if that was the reason.
    pub fn refusal(&self) -> Option<&'static str> {
        self.refused().then_some(APP_FILES_CHANGED)
    }
}

#[cfg(test)]
#[path = "upgrade/tests.rs"]
pub(crate) mod tests;
