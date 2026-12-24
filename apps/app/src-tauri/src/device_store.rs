//! This profile's device keys and paired hub in the operating system's credential store.

use std::sync::Arc;

use draftyak_transport::key_store::{
    HubRecord, NativeProfileScope, NativeStore, PairedHub, StoreError,
};

/// Store calls can wait on the system, for example for the owner to unlock a keychain, so async
/// callers go through [`crate::trust::HubTrust`], which keeps them off the runtime's workers.
#[derive(Clone, Debug)]
pub struct DeviceStore(Arc<NativeStore>);

impl From<NativeStore> for DeviceStore {
    fn from(store: NativeStore) -> Self {
        Self(Arc::new(store))
    }
}

impl DeviceStore {
    /// Opens the store of one admitted profile. A system without a usable credential store is
    /// an error with installation guidance; there is no other place to keep the keys.
    pub fn open(scope: &NativeProfileScope) -> Result<Self, StoreError> {
        NativeStore::open_profile_service(scope).map(Self::from)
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

    pub(crate) fn native(&self) -> &NativeStore {
        &self.0
    }
}
