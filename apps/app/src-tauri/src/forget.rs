//! Forgetting the paired hub: its uses end first, then this device's secrets are deleted.

use std::{
    fmt,
    fs::{self, File},
    path::Path,
    sync::Arc,
    time::Duration,
};

use draftyak_transport::key_store::{PairedHub, StoreError};
use tokio::sync::OwnedMutexGuard;

use crate::trust::{HubTrust, TrustError, Trusted};

/// Requests and streams stop at their next step; one that does not is a fault to report.
const ENDING: Duration = Duration::from_secs(5);
const MARK: &str = "hub-forget-unfinished";

/// A file that stands from the first step of forgetting to its last, so that a restart in between
/// finds a locked profile and not a paired one.
#[derive(Clone)]
pub(crate) struct Mark(Arc<Path>);

impl fmt::Debug for Mark {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Mark([redacted])")
    }
}

impl Mark {
    pub(crate) fn in_folder(folder: &Path) -> Self {
        Self(folder.join(MARK).into())
    }

    /// A folder that can't be read is an error, never an unmarked profile.
    pub(crate) fn stands(&self) -> Result<bool, StoreError> {
        self.0.try_exists().map_err(|_| StoreError::Unavailable)
    }

    /// Once the file stands it counts, whatever became of writing it.
    fn set(&self) -> Result<(), TrustError> {
        let _ = File::create(&self.0).and_then(|file| file.sync_all());
        match self.stands() {
            Ok(true) => Ok(()),
            _ => Err(TrustError::NotRecorded),
        }
    }

    fn clear(&self) -> Result<(), TrustError> {
        let _ = fs::remove_file(&self.0);
        match self.stands() {
            Ok(false) => Ok(()),
            _ => Err(TrustError::Forgetting),
        }
    }
}

/// What a window shows as the thing to forget. A decision about it ends nothing else.
#[derive(Clone, Eq, PartialEq)]
pub enum ForgetSubject {
    Pairing {
        /// The hub's public `DYK-` fingerprint.
        hub: String,
        /// This device's own certificate, which every pairing makes anew.
        certificate: [u8; 32],
    },
    /// A record that can't be read.
    Unreadable(StoreError),
    /// Forgetting began before and has to be finished.
    Unfinished,
}

impl ForgetSubject {
    pub(crate) fn of(hub: &PairedHub) -> Self {
        Self::Pairing {
            hub: hub.hub_id(),
            certificate: hub.identity().transport_spki_hash(),
        }
    }
}

impl fmt::Debug for ForgetSubject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Pairing { .. } => "Pairing([redacted])",
            Self::Unreadable(error) => error.code(),
            Self::Unfinished => "Unfinished",
        })
    }
}

impl HubTrust {
    /// Deletes this profile's keys, hub pin and pairing, and checks that they are gone. The hub
    /// master key and other profiles have their own records and keep them.
    ///
    /// From the first step on nothing is admitted. When a step fails, that stays so, also after a
    /// restart, and calling this again finishes the work. It goes on when its caller stops waiting.
    pub async fn forget(&self) -> Result<(), TrustError> {
        self.begin_forgetting(None, || Ok(())).await
    }

    /// As [`Self::forget`], but only while the profile still has what a window showed, and only
    /// where a restart in between would be noticed. `also` is its last step, for what else the app
    /// keeps about this hub: it may wait for the disk, and it runs again after a failure.
    pub async fn forget_shown(
        &self,
        shown: ForgetSubject,
        also: impl FnOnce() -> Result<(), &'static str> + Send + 'static,
    ) -> Result<(), TrustError> {
        self.begin_forgetting(Some(shown), also).await
    }

    async fn begin_forgetting(
        &self,
        shown: Option<ForgetSubject>,
        also: impl FnOnce() -> Result<(), &'static str> + Send + 'static,
    ) -> Result<(), TrustError> {
        let turn = self.turn().await;
        if shown.is_some() && shown != self.forget_subject() {
            return Err(TrustError::Changed);
        }
        let trust = self.clone();
        let decided = shown.is_some();
        tokio::spawn(async move { trust.finish_forgetting(turn, decided, also).await })
            .await
            .unwrap_or(Err(TrustError::Forgetting))
    }

    async fn finish_forgetting(
        &self,
        turn: OwnedMutexGuard<()>,
        needs_mark: bool,
        also: impl FnOnce() -> Result<(), &'static str> + Send + 'static,
    ) -> Result<(), TrustError> {
        let marked = self.step(turn, move |shared| match shared.store.mark() {
            Some(mark) => mark.set(),
            None if needs_mark => Err(TrustError::NotRecorded),
            None => Ok(()),
        });
        let ((), turn) = marked.await?;
        tokio::time::timeout(ENDING, self.fence(&turn))
            .await
            .map_err(|_| TrustError::Forgetting)?;
        self.finish(turn, |shared| {
            shared.store.native().forget_identity()?;
            also().map_err(|_| TrustError::Forgetting)?;
            shared.store.mark().map_or(Ok(()), Mark::clear)?;
            shared.publish(Trusted::Nobody);
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests;
