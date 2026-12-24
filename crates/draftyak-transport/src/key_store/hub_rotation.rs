//! Acceptance of a new hub identity key. Only a `hub-key-rotate.v1` statement signed by the key
//! that the stored pin names can replace that pin; nothing that discovery, a connection or an
//! answer presents can.

use std::fmt;

use draftyak_protocol::{
    sign,
    statements::{self, Statement, hub_key_rotate::KeyUse},
};
use sha2::{Digest, Sha256};

use super::{NativeStore, OPERATIONS, StoreError, paired::PairedHub, paired::paired_hub};
use crate::codec;

const TYPE: &str = "hub-key-rotate.v1";
const MAX_STATEMENT_BYTES: usize = 1024;
/// Unpadded base64url of a 91-byte P-256 SPKI and of a 64-byte signature.
const KEY_LENGTH: usize = 122;
const SIGNATURE_LENGTH: usize = 86;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RotationError {
    Store(StoreError),
    /// No paired hub is stored, so there is no pin to replace.
    NotPaired,
    /// Not a canonical typed statement that the accompanying outgoing key signed.
    Invalid,
    /// The stored pin already names this notice's successor.
    Repeated,
    /// Signed by a key other than the one the stored pin names.
    UntrustedKey,
    OtherHub,
    WrongEpoch,
    SuccessorRefused,
}
impl RotationError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Store(error) => error.code(),
            Self::NotPaired => "HUB_KEY_NOT_PAIRED",
            Self::Invalid => "HUB_KEY_NOTICE_INVALID",
            Self::Repeated => "HUB_KEY_NOTICE_REPEATED",
            Self::UntrustedKey => "HUB_KEY_UNTRUSTED",
            Self::OtherHub => "HUB_KEY_OTHER_HUB",
            Self::WrongEpoch => "HUB_KEY_WRONG_EPOCH",
            Self::SuccessorRefused => "HUB_KEY_SUCCESSOR_REFUSED",
        }
    }
}
impl fmt::Display for RotationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Store(error) => error.fmt(f),
            Self::NotPaired => f.write_str("no paired hub to change"),
            Self::Invalid => f.write_str("hub key notice is not valid"),
            Self::Repeated => f.write_str("hub key notice was already accepted"),
            Self::UntrustedKey => f.write_str("hub key notice is not signed by the paired hub"),
            Self::OtherHub => f.write_str("hub key notice names another hub"),
            Self::WrongEpoch => f.write_str("hub key notice names another epoch"),
            Self::SuccessorRefused => f.write_str("hub key notice names an unusable key"),
        }
    }
}
impl std::error::Error for RotationError {}
impl From<StoreError> for RotationError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Missing => Self::NotPaired,
            error => Self::Store(error),
        }
    }
}

/// A received rotation notice: the outgoing hub key, the exact statement bytes and their
/// signature. Holding one proves nothing until it is checked against the paired hub.
#[derive(Clone)]
pub struct HubKeyRotation {
    outgoing: Vec<u8>,
    statement: Vec<u8>,
    signature: Vec<u8>,
}
impl fmt::Debug for HubKeyRotation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubKeyRotation([redacted])")
    }
}
impl HubKeyRotation {
    /// `outgoing_key` and `signature` are the hub's unpadded base64url values.
    pub fn new(
        outgoing_key: &str,
        statement: &[u8],
        signature: &str,
    ) -> Result<Self, RotationError> {
        let fixed = |text: &str, length: usize| {
            (text.len() == length)
                .then(|| sign::base64url_decode(text))
                .flatten()
                .ok_or(RotationError::Invalid)
        };
        if statement.is_empty() || statement.len() > MAX_STATEMENT_BYTES {
            return Err(RotationError::Invalid);
        }
        Ok(Self {
            outgoing: fixed(outgoing_key, KEY_LENGTH)?,
            statement: statement.to_vec(),
            signature: fixed(signature, SIGNATURE_LENGTH)?,
        })
    }

    /// Checks this notice against `hub` and returns its successor's pin. Nothing is stored.
    /// The hub's clock is not proven monotonic, so `iat` decides nothing: a notice counts only
    /// while the stored pin still names its signer, which no earlier or replayed notice can meet.
    pub fn verify(&self, hub: &PairedHub) -> Result<[u8; 32], RotationError> {
        let Some(Statement::Rotate(notice)) = statements::open_typed_statement(
            TYPE,
            &self.statement,
            &self.signature,
            &self.outgoing,
        ) else {
            return Err(RotationError::Invalid);
        };
        // A key use the contract gains later must be decided here before it can change anything.
        match notice.key_use {
            KeyUse::Identity => {}
        }
        let successor =
            pin_of(&sign::base64url_decode(&notice.new_key).ok_or(RotationError::Invalid)?);
        let pin = hub.identity().hub_pin();
        if pin_of(&self.outgoing) != pin {
            return Err(if successor == pin {
                RotationError::Repeated
            } else {
                RotationError::UntrustedKey
            });
        }
        if notice.hub != codec::hex(&pin) {
            return Err(RotationError::OtherHub);
        }
        if notice.epoch != hub.pairing().epoch() {
            return Err(RotationError::WrongEpoch);
        }
        if successor == pin
            || successor == hub.identity().transport_spki_hash()
            || successor == pin_of(&hub.identity().signing_public_key())
        {
            return Err(RotationError::SuccessorRefused);
        }
        Ok(successor)
    }
}
fn pin_of(spki: &[u8]) -> [u8; 32] {
    Sha256::digest(spki).into()
}

impl NativeStore {
    /// Checks `notice` against the stored hub and replaces its pin with the successor's in one
    /// record write, keeping the device's own keys. A refused notice changes nothing.
    pub fn accept_rotation(&self, notice: &HubKeyRotation) -> Result<PairedHub, RotationError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        let mut wire = self.wire()?;
        wire.hid = codec::hex(&notice.verify(&paired_hub(&wire)?)?);
        Ok(self.replace_hub(&wire)?)
    }
}
