//! Persisted native device keys and unchanged hub pin. No pairing or authorization authority.

use std::{
    fmt,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

use draftyak_protocol::{jcs, sign};
use p256::{ecdsa::SigningKey, pkcs8::DecodePrivateKey};
use rcgen::{KeyPair, PKCS_ECDSA_P256_SHA256};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use crate::{
    codec,
    tls::{DialError, Identity, PinnedConnection},
};

#[cfg(test)]
mod forget_tests;
mod hub_rotation;
#[cfg(all(test, feature = "native-store", not(feature = "mock-store")))]
mod linux_environment;
mod master_key;
mod paired;
#[cfg(feature = "native-store")]
mod platform;
mod profile_scope;
mod recovery_code;
#[cfg(any(test, feature = "mock-store"))]
pub mod testing;

pub use hub_rotation::{HubKeyRotation, RotationError};
pub use master_key::{NativeHubMasterKey, NativeHubMasterKeyStore};
pub use paired::{HubPairing, HubRecord, PairedHub, SigningError};
pub use profile_scope::NativeProfileScope;
pub use recovery_code::{KeptRecoveryCode, NativeRecoveryCodeStore, RecoveryCode, RecoveryStage};

const SERVICE: &str = "com.draftyak.transport.device.v1";
const MAX_RECORD_BYTES: usize = 2048;
// The backing stores offer no cross-process compare-and-set. Initial creation
// requires exclusive trusted initialization in addition to this process lock.
static OPERATIONS: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StoreError {
    InvalidInput,
    Unavailable,
    Missing,
    AlreadyExists,
    Corrupt,
    WriteFailed,
    InvalidKey,
}
impl StoreError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidInput => "STORE_INVALID_INPUT",
            Self::Unavailable => "STORE_UNAVAILABLE",
            Self::Missing => "STORE_MISSING",
            Self::AlreadyExists => "STORE_ALREADY_EXISTS",
            Self::Corrupt => "STORE_CORRUPT",
            Self::WriteFailed => "STORE_WRITE_FAILED",
            Self::InvalidKey => "STORE_INVALID_KEY",
        }
    }
}
impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidInput => "invalid native store input",
            Self::Unavailable if cfg!(all(target_os = "linux", feature = "native-store")) => {
                "native store unavailable; install or enable Secret Service (GNOME Keyring or KWallet), unlock it, and retry"
            }
            Self::Unavailable => "native store unavailable",
            Self::Missing => "native identity missing",
            Self::AlreadyExists => "native identity already exists",
            Self::Corrupt => "native identity corrupt",
            Self::WriteFailed => "native store write failed",
            Self::InvalidKey => "native identity key invalid",
        })
    }
}
impl std::error::Error for StoreError {}

pub struct StoredIdentity {
    transport: Identity,
    signing: SigningKey,
    hid: [u8; 32],
}
impl fmt::Debug for StoredIdentity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("StoredIdentity([redacted])")
    }
}
impl StoredIdentity {
    pub fn transport_spki_hash(&self) -> [u8; 32] {
        self.transport.spki_hash()
    }
    pub fn signing_public_key(&self) -> [u8; 91] {
        sign::spki_der(self.signing_handle().verifying_key())
    }
    pub fn hub_pin(&self) -> [u8; 32] {
        self.hid
    }
    pub(crate) fn signing_handle(&self) -> &SigningKey {
        &self.signing
    }
    pub async fn connect(&self, address: SocketAddr) -> Result<PinnedConnection, crate::Error> {
        PinnedConnection::connect(address, &self.transport, self.hid).await
    }

    /// Opens one connection that only this identity's hub can complete, or says why not. For a
    /// pairing attempt and for the device that waits for its confirmation.
    pub async fn dial(&self, address: &str) -> Result<PinnedConnection, DialError> {
        PinnedConnection::dial(address, &self.transport, self.hid).await
    }

    /// Connects this stored identity to its decoded native pairing window.
    pub async fn connect_for_pairing(
        &self,
        payload: &crate::payload::Payload,
        address_index: usize,
    ) -> Result<PinnedConnection, crate::Error> {
        if self.hid != payload.hub_pin() {
            return Err(crate::Error::InvalidInput);
        }
        PinnedConnection::connect_for_pairing(payload, address_index, &self.transport).await
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireIdentity {
    v: u8,
    transport_key: String,
    signing_key: String,
    hid: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pairing: Option<paired::WirePairing>,
}
impl Drop for WireIdentity {
    fn drop(&mut self) {
        self.transport_key.zeroize();
        self.signing_key.zeroize();
    }
}
fn encode(wire: &WireIdentity) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    let encoded = Zeroizing::new(
        jcs::canonicalize(wire)
            .map_err(|_| StoreError::InvalidInput)?
            .into_bytes(),
    );
    if encoded.len() > MAX_RECORD_BYTES {
        return Err(StoreError::InvalidInput);
    }
    Ok(encoded)
}
/// Version 1 holds an identity alone; version 2 adds the completed pairing.
fn read_wire(bytes: &[u8]) -> Result<WireIdentity, StoreError> {
    if bytes.len() > MAX_RECORD_BYTES {
        return Err(StoreError::Corrupt);
    }
    let wire: WireIdentity =
        serde_json::from_value(jcs::parse_strict(bytes).map_err(|_| StoreError::Corrupt)?)
            .map_err(|_| StoreError::Corrupt)?;
    let known = match (wire.v, &wire.pairing) {
        (1, None) => true,
        (2, Some(pairing)) => pairing.valid(),
        _ => false,
    };
    if !known || encode(&wire).map_err(|_| StoreError::Corrupt)?.as_slice() != bytes {
        return Err(StoreError::Corrupt);
    }
    Ok(wire)
}
fn identity(wire: &WireIdentity) -> Result<StoredIdentity, StoreError> {
    let hid = codec::unhex::<32>(&wire.hid).ok_or(StoreError::Corrupt)?;
    let transport_key =
        Zeroizing::new(sign::base64url_decode(&wire.transport_key).ok_or(StoreError::Corrupt)?);
    let signing_key =
        Zeroizing::new(sign::base64url_decode(&wire.signing_key).ok_or(StoreError::Corrupt)?);
    let transport = Identity::from_pkcs8(&transport_key).map_err(|_| StoreError::Corrupt)?;
    let signing = SigningKey::from_pkcs8_der(&signing_key).map_err(|_| StoreError::Corrupt)?;
    let signing_spki = sign::spki_der(signing.verifying_key());
    use sha2::{Digest, Sha256};
    if transport.spki_hash() == <[u8; 32]>::from(Sha256::digest(signing_spki)) {
        return Err(StoreError::Corrupt);
    }
    Ok(StoredIdentity {
        transport,
        signing,
        hid,
    })
}
fn generated(hid: [u8; 32]) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    let transport =
        KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).map_err(|_| StoreError::InvalidKey)?;
    let signing =
        KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).map_err(|_| StoreError::InvalidKey)?;
    let transport_bytes = Zeroizing::new(transport.serialize_der());
    let signing_bytes = Zeroizing::new(signing.serialize_der());
    let wire = WireIdentity {
        v: 1,
        transport_key: sign::base64url_encode(&transport_bytes),
        signing_key: sign::base64url_encode(&signing_bytes),
        hid: codec::hex(&hid),
        pairing: None,
    };
    encode(&wire).map_err(|_| StoreError::InvalidKey)
}
fn profile(value: &str) -> Result<(), StoreError> {
    if value.is_empty()
        || value.len() > 32
        || !value.as_bytes()[0].is_ascii_lowercase()
        || value.ends_with('-')
        || !value
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
    {
        return Err(StoreError::InvalidInput);
    }
    Ok(())
}
trait RecordStore: Send + Sync {
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError>;
    fn write(&self, bytes: &[u8]) -> Result<(), StoreError>;
    fn remove(&self) -> Result<(), StoreError>;
}

pub struct NativeStore {
    record: Arc<dyn RecordStore>,
}
impl fmt::Debug for NativeStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("NativeStore([redacted])")
    }
}
impl NativeStore {
    pub fn open(name: &str) -> Result<Self, StoreError> {
        profile(name)?;
        #[cfg(feature = "native-store")]
        {
            Ok(Self {
                record: platform::open(SERVICE, name)?,
            })
        }
        #[cfg(not(feature = "native-store"))]
        {
            let _ = SERVICE;
            Err(StoreError::Unavailable)
        }
    }
    /// Opens the native identity record for an explicitly selected profile scope.
    /// The scope identifies a record only; it supplies no admission or pairing authority.
    pub fn open_profile(scope: &NativeProfileScope) -> Result<Self, StoreError> {
        let account = scope.backend_record_name();
        #[cfg(feature = "native-store")]
        {
            Ok(Self {
                record: platform::open(SERVICE, account)?,
            })
        }
        #[cfg(not(feature = "native-store"))]
        {
            let _ = (SERVICE, account);
            Err(StoreError::Unavailable)
        }
    }
    /// Opens this profile's distinct OS keychain service and scoped record.
    /// The existing record-only API and its persisted namespace stay unchanged.
    /// Callers must still hold their original native admission and lifetime.
    pub fn open_profile_service(scope: &NativeProfileScope) -> Result<Self, StoreError> {
        let service = scope.backend_service_name();
        let account = scope.backend_record_name();
        #[cfg(feature = "native-store")]
        {
            Ok(Self {
                record: platform::open(service, account)?,
            })
        }
        #[cfg(not(feature = "native-store"))]
        {
            let _ = (service, account);
            Err(StoreError::Unavailable)
        }
    }
    fn read(&self) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        let bytes = self.record.read()?;
        if bytes
            .as_ref()
            .is_some_and(|value| value.len() > MAX_RECORD_BYTES)
        {
            return Err(StoreError::Corrupt);
        }
        Ok(bytes)
    }
    fn wire(&self) -> Result<WireIdentity, StoreError> {
        read_wire(&self.read()?.ok_or(StoreError::Missing)?)
    }
    pub fn load_identity(&self) -> Result<StoredIdentity, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        identity(&self.wire()?)
    }
    fn require_missing(&self) -> Result<(), StoreError> {
        match self.wire() {
            Err(StoreError::Missing) => Ok(()),
            Ok(wire) => {
                identity(&wire)?;
                Err(StoreError::AlreadyExists)
            }
            Err(error) => Err(error),
        }
    }
    /// A record that does not read back is refused and left for recovery: without
    /// compare-and-set, removing it could delete another writer's record.
    fn write_verified(&self, bytes: &[u8]) -> Result<(), StoreError> {
        self.record.write(bytes)?;
        if self.read()?.is_none_or(|stored| stored.as_slice() != bytes) {
            return Err(StoreError::WriteFailed);
        }
        Ok(())
    }
    /// Caller owns exclusive trusted first initialization. No backend CAS or OS lease is implied.
    pub fn create_identity(&self, hid: [u8; 32]) -> Result<StoredIdentity, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        self.require_missing()?;
        let bytes = generated(hid)?;
        let created = identity(&read_wire(&bytes)?)?;
        // Refuse an entry observed during generation instead of overwriting it.
        self.require_missing()?;
        self.write_verified(&bytes)?;
        Ok(created)
    }
    /// Deletes only this profile's exact persisted identity record and verifies its absence.
    /// The native caller must authorize forgetting, retire the paired session,
    /// and join its original consumers before deleting their stored keys.
    /// Existing in-memory identities are not revoked or erased by this call.
    /// The process operation lock does not provide a cross-process lifecycle lease.
    pub fn forget_identity(&self) -> Result<(), StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        self.record.remove()?;
        if self.read()?.is_some() {
            return Err(StoreError::WriteFailed);
        }
        Ok(())
    }
    #[cfg(any(test, feature = "mock-store"))]
    fn remove_for_test(&self) -> Result<(), StoreError> {
        self.forget_identity()
    }
}
