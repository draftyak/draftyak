//! What every start of this profile's own hub needs: its master key, which only the operating
//! system's credential store holds, the bootstrap secret of this app launch and, until the hub has
//! an owner, the recovery code.

use std::{
    ffi::OsStr,
    fmt, fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

use draftyak_transport::{
    key_store::{NativeHubMasterKeyStore, StoreError},
    sidecar::{SidecarError, random_bootstrap_secret},
};
use zeroize::Zeroizing;

use crate::{
    hub_child::wire::StartFrame,
    sidecar::{StartMaterial, StartMaterialUnavailable},
};

/// The bootstrap secret of one app launch, which every hub start of that launch gets.
#[derive(Clone)]
pub struct LaunchSecret(Arc<Zeroizing<[u8; 16]>>);
impl fmt::Debug for LaunchSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LaunchSecret([redacted])")
    }
}
impl LaunchSecret {
    pub fn random() -> Result<Self, SidecarError> {
        Ok(Self(Arc::new(random_bootstrap_secret()?)))
    }
    pub(crate) fn bytes(&self) -> &[u8; 16] {
        &self.0
    }
}

/// The recovery code for the frame of one start, or `None` once the hub takes none any more. The
/// argument says whether the data folder holds a hub already. An error is a fixed code, and the hub
/// doesn't start then.
pub type RecoveryForStart =
    Box<dyn FnMut(bool) -> Result<Option<Zeroizing<[u8; 20]>>, &'static str> + Send>;

/// Why a hub start gets no material. There is no way around a missing key: no file, no passphrase
/// and no new key.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// This app doesn't hold the profile's data folder any more.
    ProfileLost,
    /// Nobody can tell whether the data folder holds a hub.
    FolderUnreadable,
    /// The data folder holds a hub, and the credential store has no key for it.
    Missing,
    /// The stored key is damaged. It stays as it is.
    Damaged,
    Store(StoreError),
    /// The recovery code that has to go along isn't there, for this reason.
    Recovery(&'static str),
}
impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::ProfileLost => "SIDECAR_PROFILE_UNAVAILABLE",
            Self::FolderUnreadable => "HUB_FOLDER_UNREADABLE",
            Self::Missing => "HUB_MASTER_KEY_MISSING",
            Self::Damaged => "HUB_MASTER_KEY_DAMAGED",
            Self::Store(error) => error.code(),
            Self::Recovery(code) => code,
        }
    }
}
impl From<StoreError> for Refusal {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Corrupt => Self::Damaged,
            error => Self::Store(error),
        }
    }
}

/// Why the last start was refused, or `None` if it wasn't. [`StartMaterial`] itself can't say so.
#[derive(Clone, Debug, Default)]
pub struct LastRefusal(Arc<Mutex<Option<Refusal>>>);
impl LastRefusal {
    pub fn code(&self) -> Option<&'static str> {
        let last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        last.map(Refusal::code)
    }
}

/// Reads the key again for every start, so that a store that was locked can be unlocked in between
/// and no key stays in this process.
pub struct HubStartMaterial {
    folder: Box<dyn FnMut() -> Option<PathBuf> + Send>,
    store: Box<dyn FnMut() -> Result<NativeHubMasterKeyStore, StoreError> + Send>,
    recovery: RecoveryForStart,
    secret: LaunchSecret,
    last: LastRefusal,
}
impl fmt::Debug for HubStartMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubStartMaterial([redacted])")
    }
}

impl HubStartMaterial {
    /// `folder` gives the data folder for as long as this app holds it. `store` opens the key's
    /// record of the same profile.
    pub fn new(
        folder: impl FnMut() -> Option<PathBuf> + Send + 'static,
        store: impl FnMut() -> Result<NativeHubMasterKeyStore, StoreError> + Send + 'static,
        recovery: RecoveryForStart,
        secret: LaunchSecret,
    ) -> Self {
        Self {
            folder: Box::new(folder),
            store: Box::new(store),
            recovery,
            secret,
            last: LastRefusal::default(),
        }
    }

    pub fn last_refusal(&self) -> LastRefusal {
        self.last.clone()
    }

    fn frame(&mut self) -> Result<StartFrame, Refusal> {
        let folder = (self.folder)().ok_or(Refusal::ProfileLost)?;
        let hub_there = holds_hub(&folder)?;
        let store = (self.store)()?;
        let key = match store.load() {
            // A start that ended before the hub wrote anything leaves its key for the next one.
            Ok(key) => key,
            Err(StoreError::Missing) if hub_there => return Err(Refusal::Missing),
            Err(StoreError::Missing) => {
                let key = store.create_for_owned_first_initialization()?;
                if (self.folder)().as_ref() != Some(&folder) {
                    return Err(Refusal::ProfileLost);
                }
                key
            }
            Err(error) => return Err(error.into()),
        };
        let key = key.into_native_owned_material();
        let code = (self.recovery)(hub_there).map_err(Refusal::Recovery)?;
        Ok(StartFrame::new(&key, self.secret.bytes(), code.as_deref()))
    }
}

impl StartMaterial for HubStartMaterial {
    fn start_frame(&mut self) -> Result<StartFrame, StartMaterialUnavailable> {
        let frame = self.frame();
        let mut last = self.last.0.lock().unwrap_or_else(PoisonError::into_inner);
        *last = frame.as_ref().err().copied();
        frame.map_err(|_| StartMaterialUnavailable)
    }
}

fn holds_hub(folder: &Path) -> Result<bool, Refusal> {
    let mut entries = fs::read_dir(folder).map_err(|_| Refusal::FolderUnreadable)?;
    entries.try_fold(false, |found, entry| {
        let entry = entry.map_err(|_| Refusal::FolderUnreadable)?;
        Ok(found || is_hub_file(&entry.file_name()))
    })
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

#[cfg(test)]
mod tests;
