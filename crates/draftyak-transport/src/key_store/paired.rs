//! The one hub a profile is paired with, kept in the identity's single record. Every change
//! replaces the device's keys, the hub's pin and what pairing settled together, so an interrupted
//! change leaves the old record or the new one. As for first creation, the caller excludes other
//! processes: the backing stores offer no compare-and-set.

use std::{collections::HashSet, fmt};

use draftyak_protocol::statements::common::{MAX_SAFE, id};
use serde::{Deserialize, Serialize};

use super::{
    NativeStore, OPERATIONS, StoreError, StoredIdentity, WireIdentity, encode, generated, identity,
    read_wire,
};
use crate::{
    payload,
    statements::{PreparedStatement, SignedStatement, StatementError},
    tls::{DialError, PinnedConnection},
};

const MAX_ADDRESSES: usize = 8;

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct WirePairing {
    device_id: String,
    epoch: u64,
    addresses: Vec<String>,
}
impl WirePairing {
    /// A pairing code's own limits, so whatever pairing accepted always fits the record.
    pub(super) fn valid(&self) -> bool {
        id(&self.device_id)
            && self.epoch <= MAX_SAFE
            && self.addresses.len() <= MAX_ADDRESSES
            && self.addresses.iter().map(String::len).sum::<usize>() <= payload::MAX_PAYLOAD_LENGTH
            && self.addresses.iter().all(|value| payload::address(value))
            && self.addresses.iter().collect::<HashSet<_>>().len() == self.addresses.len()
    }
}

/// What pairing settled: this device's ID at the hub, the hub's epoch and where it listens.
#[derive(Clone, Eq, PartialEq)]
pub struct HubPairing(WirePairing);
impl fmt::Debug for HubPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubPairing([redacted])")
    }
}
impl HubPairing {
    /// `addresses` stays empty for a hub whose address the caller learns at every start.
    pub fn new(device_id: &str, epoch: u64, addresses: &[String]) -> Result<Self, StoreError> {
        let pairing = WirePairing {
            device_id: device_id.to_owned(),
            epoch,
            addresses: addresses.to_vec(),
        };
        if !pairing.valid() {
            return Err(StoreError::InvalidInput);
        }
        Ok(Self(pairing))
    }
    pub fn device_id(&self) -> &str {
        &self.0.device_id
    }
    pub fn epoch(&self) -> u64 {
        self.0.epoch
    }
    pub fn addresses(&self) -> &[String] {
        &self.0.addresses
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SigningError {
    Statement(StatementError),
    OtherDevice,
    OtherEpoch,
}
impl SigningError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Statement(error) => error.code(),
            Self::OtherDevice => "STATEMENT_OTHER_DEVICE",
            Self::OtherEpoch => "STATEMENT_OTHER_EPOCH",
        }
    }
}
impl fmt::Display for SigningError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Statement(error) => error.fmt(f),
            Self::OtherDevice => f.write_str("statement names another device"),
            Self::OtherEpoch => f.write_str("statement names another epoch"),
        }
    }
}
impl std::error::Error for SigningError {}

/// The paired hub as stored: this device's keys, the hub's pin and what pairing settled.
pub struct PairedHub {
    identity: StoredIdentity,
    pairing: HubPairing,
}
impl fmt::Debug for PairedHub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PairedHub([redacted])")
    }
}
impl PairedHub {
    pub fn identity(&self) -> &StoredIdentity {
        &self.identity
    }
    pub fn pairing(&self) -> &HubPairing {
        &self.pairing
    }
    /// The hub's public `DYK-` fingerprint, as pairing showed it.
    pub fn hub_id(&self) -> String {
        payload::hub_id(&self.identity.hub_pin())
    }
    /// Opens one connection that only the pinned hub can complete, with the stored transport key.
    pub async fn connect(&self, address: &str) -> Result<PinnedConnection, DialError> {
        PinnedConnection::dial(address, &self.identity.transport, self.identity.hid).await
    }
    /// Signs the reviewed statement only when it names this hub, this device and its epoch.
    pub fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, SigningError> {
        if statement.statement().device() != self.pairing.device_id() {
            return Err(SigningError::OtherDevice);
        }
        if statement.statement().epoch() != self.pairing.epoch() {
            return Err(SigningError::OtherEpoch);
        }
        statement
            .sign(&self.identity)
            .map_err(SigningError::Statement)
    }
}

/// A profile's readable record.
#[derive(Debug)]
pub enum HubRecord {
    /// Keys made for a pairing attempt that has not completed.
    Unfinished(StoredIdentity),
    Paired(PairedHub),
}

fn same_keys(left: &StoredIdentity, right: &StoredIdentity) -> bool {
    left.hid == right.hid
        && left.transport_spki_hash() == right.transport_spki_hash()
        && left.signing_public_key() == right.signing_public_key()
}
fn hub_record(wire: &WireIdentity) -> Result<HubRecord, StoreError> {
    let identity = identity(wire)?;
    Ok(match &wire.pairing {
        None => HubRecord::Unfinished(identity),
        Some(pairing) => HubRecord::Paired(PairedHub {
            identity,
            pairing: HubPairing(pairing.clone()),
        }),
    })
}
/// The paired hub that `wire` holds; keys without a completed pairing count as none.
pub(super) fn paired_hub(wire: &WireIdentity) -> Result<PairedHub, StoreError> {
    match hub_record(wire)? {
        HubRecord::Paired(hub) => Ok(hub),
        HubRecord::Unfinished(_) => Err(StoreError::Missing),
    }
}

impl NativeStore {
    /// Reads the profile's record. Only [`StoreError::Missing`] means that there is none; every
    /// other error leaves the profile's state unknown.
    pub fn load_hub(&self) -> Result<HubRecord, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        hub_record(&self.wire()?)
    }

    /// Fresh keys for one pairing attempt with the hub that `hid` pins, after the owner's
    /// consent. Keys of an attempt that has not completed are replaced; a paired hub, and a
    /// record that cannot be read, are refused and kept.
    pub fn prepare_identity(&self, hid: [u8; 32]) -> Result<StoredIdentity, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        self.require_unpaired()?;
        let bytes = generated(hid)?;
        let fresh = identity(&read_wire(&bytes)?)?;
        // Refuse a hub paired during generation instead of overwriting it.
        self.require_unpaired()?;
        self.write_verified(&bytes)?;
        Ok(fresh)
    }

    fn require_unpaired(&self) -> Result<(), StoreError> {
        match self.wire() {
            Err(StoreError::Missing) => Ok(()),
            Ok(wire) => match hub_record(&wire)? {
                HubRecord::Unfinished(_) => Ok(()),
                HubRecord::Paired(_) => Err(StoreError::AlreadyExists),
            },
            Err(error) => Err(error),
        }
    }

    /// Records that the hub confirmed the device whose keys `attempted` holds. Repeating the
    /// same completion returns the stored hub; any other hub or device is refused.
    pub fn complete_pairing(
        &self,
        attempted: &StoredIdentity,
        pairing: &HubPairing,
    ) -> Result<PairedHub, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        let mut wire = self.wire()?;
        let same = same_keys(&identity(&wire)?, attempted);
        match &wire.pairing {
            Some(stored) if same && *stored == pairing.0 => return paired_hub(&wire),
            Some(_) => return Err(StoreError::AlreadyExists),
            None if !same => return Err(StoreError::InvalidInput),
            None => {}
        }
        wire.v = 2;
        wire.pairing = Some(pairing.0.clone());
        self.replace_hub(&wire)
    }

    /// Records a later epoch that the pinned hub reported. `hub` must still be the stored one.
    pub fn advance_epoch(&self, hub: &PairedHub, epoch: u64) -> Result<PairedHub, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        let mut wire = self.wire()?;
        let stored = paired_hub(&wire)?;
        if !same_keys(&stored.identity, &hub.identity)
            || stored.pairing != hub.pairing
            || epoch <= stored.pairing.epoch()
            || epoch > MAX_SAFE
        {
            return Err(StoreError::InvalidInput);
        }
        if let Some(pairing) = &mut wire.pairing {
            pairing.epoch = epoch;
        }
        self.replace_hub(&wire)
    }

    /// Replaces the whole record in one write and returns the hub a restart loads from it.
    pub(super) fn replace_hub(&self, wire: &WireIdentity) -> Result<PairedHub, StoreError> {
        let bytes = encode(wire)?;
        let next = paired_hub(&read_wire(&bytes)?)?;
        self.write_verified(&bytes)?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests;
