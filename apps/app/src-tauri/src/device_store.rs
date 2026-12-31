//! This profile's device keys and paired hub in the operating system's credential store.

use std::{path::Path, sync::Arc};

use draftyak_transport::key_store::{
    HubRecord, NativeProfileScope, NativeStore, PairedHub, StoreError, StoredIdentity,
};

use crate::forget::Mark;

/// Store calls can wait on the system, for example for the owner to unlock a keychain, so async
/// callers go through [`crate::trust::HubTrust`], which keeps them off the runtime's workers.
#[derive(Clone, Debug)]
pub struct DeviceStore(Arc<NativeStore>, Option<Mark>);

impl From<NativeStore> for DeviceStore {
    fn from(store: NativeStore) -> Self {
        Self(Arc::new(store), None)
    }
}

impl DeviceStore {
    /// Opens the store of one admitted profile. A system without a usable credential store is
    /// an error with installation guidance; there is no other place to keep the keys.
    pub fn open(scope: &NativeProfileScope) -> Result<Self, StoreError> {
        NativeStore::open_profile_service(scope).map(Self::from)
    }

    /// Keeps in the profile's own `folder` that forgetting its hub has begun, for as long as it
    /// isn't finished. No window can forget the hub of a store without such a folder.
    pub fn marking_in(self, folder: &Path) -> Self {
        Self(self.0, Some(Mark::in_folder(folder)))
    }

    pub(crate) fn mark(&self) -> Option<&Mark> {
        self.1.as_ref()
    }

    /// The paired hub, or `None` when no pairing has completed. A record that cannot be read
    /// is an error, never an unpaired profile.
    pub(crate) fn paired_hub(&self) -> Result<Option<PairedHub>, StoreError> {
        match self.0.load_hub() {
            Ok(HubRecord::Paired(hub)) => Ok(Some(hub)),
            Ok(HubRecord::Unfinished(_)) | Err(StoreError::Missing) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// The keys of a pairing with the hub that `hub_pin` names that has not completed.
    pub(crate) fn unfinished(
        &self,
        hub_pin: [u8; 32],
    ) -> Result<Option<StoredIdentity>, StoreError> {
        match self.0.load_hub() {
            Ok(HubRecord::Unfinished(keys)) if keys.hub_pin() == hub_pin => Ok(Some(keys)),
            Ok(HubRecord::Unfinished(_)) | Err(StoreError::Missing) => Ok(None),
            Ok(HubRecord::Paired(_)) => Err(StoreError::AlreadyExists),
            Err(error) => Err(error),
        }
    }

    /// Deletes this computer's keys for a hub that ran on it, once another one takes its place. The
    /// keys for a hub on another computer stay.
    pub fn forget_own_hub(&self) -> Result<(), StoreError> {
        match self.0.load_hub() {
            Ok(HubRecord::Paired(hub)) if !hub.pairing().addresses().is_empty() => Ok(()),
            Ok(_) => self.0.forget_identity(),
            Err(StoreError::Missing) => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn native(&self) -> &NativeStore {
        &self.0
    }
}
