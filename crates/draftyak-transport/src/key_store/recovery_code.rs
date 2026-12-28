//! The recovery code of a hub's first start, kept until its owner has written it down. The hub
//! takes the code once and never gives it back, so only this entry can still show it.

use std::{fmt, sync::Arc};

use zeroize::Zeroizing;

use super::{NativeProfileScope, OPERATIONS, RecordStore, StoreError};

const CODE_BYTES: usize = 20;
const GROUPS: usize = 8;
const GROUP_SYMBOLS: usize = 4;
const RECORD_BYTES: usize = 1 + CODE_BYTES;
const OFFERED: u8 = 1;
const SETTLED: u8 = 2;
// RFC 4648 base32, as formatRecoveryCode in apps/hub/src/recovery/recovery-code.ts writes it.
const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// 160 bits from the system's secure random source, erased when dropped.
pub struct RecoveryCode(Zeroizing<[u8; CODE_BYTES]>);

impl fmt::Debug for RecoveryCode {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("RecoveryCode([redacted])")
    }
}

impl RecoveryCode {
    /// A fresh code that is kept nowhere.
    pub fn random() -> Result<Self, StoreError> {
        let mut material = Zeroizing::new([0_u8; CODE_BYTES]);
        secure_random(&mut material)?;
        Ok(Self(material))
    }

    /// What the hub's start frame carries.
    pub fn bytes(&self) -> &[u8; CODE_BYTES] {
        &self.0
    }

    /// What its owner writes down: eight groups of four symbols.
    pub fn groups(&self) -> [Zeroizing<String>; GROUPS] {
        std::array::from_fn(|group| {
            let mut text = Zeroizing::new(String::with_capacity(GROUP_SYMBOLS));
            for symbol in 0..GROUP_SYMBOLS {
                let bit = (group * GROUP_SYMBOLS + symbol) * 5;
                let high = u16::from(self.0[bit / 8]) << 8;
                let low = self.0.get(bit / 8 + 1).copied().map_or(0, u16::from);
                let index = ((high | low) >> (11 - bit % 8)) & 31;
                text.push(char::from(ALPHABET[usize::from(index)]));
            }
            text
        })
    }
}

/// Whether hub starts still carry the kept code.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryStage {
    /// Every start carries it, because the hub has no owner yet.
    Offered,
    /// The hub may have an owner. The code is kept only to be shown.
    Settled,
}

#[derive(Debug)]
pub struct KeptRecoveryCode {
    pub code: RecoveryCode,
    pub stage: RecoveryStage,
}

/// Uses the same native record backend and process operation lock as identities. As for the hub's
/// master key, callers hold their profile: there is no compare-and-set across processes.
pub struct NativeRecoveryCodeStore {
    pub(super) record: Arc<dyn RecordStore>,
}

impl fmt::Debug for NativeRecoveryCodeStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("NativeRecoveryCodeStore([redacted])")
    }
}

impl NativeRecoveryCodeStore {
    /// Opens only the selected profile's own entry. Missing native support refuses rather than
    /// selecting another backend.
    pub fn open_profile(scope: &NativeProfileScope) -> Result<Self, StoreError> {
        let (service, account) = (
            scope.backend_recovery_code_service_name(),
            scope.backend_recovery_code_record_name(),
        );
        #[cfg(feature = "native-store")]
        {
            Ok(Self {
                record: super::platform::open(service, account)?,
            })
        }
        #[cfg(not(feature = "native-store"))]
        {
            let _ = (service, account);
            Err(StoreError::Unavailable)
        }
    }

    /// The kept code. [`StoreError::Missing`] means that none waits for its owner.
    pub fn load(&self) -> Result<KeptRecoveryCode, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        self.read()?.ok_or(StoreError::Missing)
    }

    /// The code for the starts of a hub that holds none yet: the kept one, or a fresh one in place of
    /// a missing or damaged entry.
    pub fn offer(&self) -> Result<RecoveryCode, StoreError> {
        self.offer_with_random(secure_random)
    }

    fn offer_with_random(
        &self,
        fill: impl FnOnce(&mut [u8; CODE_BYTES]) -> Result<(), StoreError>,
    ) -> Result<RecoveryCode, StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        match self.readable()? {
            Some(kept) if kept.stage == RecoveryStage::Offered => return Ok(kept.code),
            // Nobody has confirmed this one either, so the next hub gets it and nothing is lost.
            Some(kept) => {
                self.write(&kept.code, RecoveryStage::Offered)?;
                return Ok(kept.code);
            }
            None => {}
        }
        let mut material = Zeroizing::new([0_u8; CODE_BYTES]);
        fill(&mut material)?;
        // Refuse a code that appeared during generation instead of overwriting it.
        if self.readable()?.is_some() {
            return Err(StoreError::AlreadyExists);
        }
        let code = RecoveryCode(material);
        self.write(&code, RecoveryStage::Offered)?;
        Ok(code)
    }

    /// Ends the offers, before the hub can get an owner. Without a kept code there is nothing to do.
    pub fn settle(&self) -> Result<(), StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        match self.read()? {
            Some(kept) if kept.stage == RecoveryStage::Offered => {
                self.write(&kept.code, RecoveryStage::Settled)
            }
            _ => Ok(()),
        }
    }

    /// Deletes the code once its owner has written it down, and verifies its absence.
    pub fn forget(&self) -> Result<(), StoreError> {
        let _guard = OPERATIONS.lock().map_err(|_| StoreError::Unavailable)?;
        self.record.remove()?;
        if self.record.read()?.is_some() {
            return Err(StoreError::WriteFailed);
        }
        Ok(())
    }

    /// Damage counts as nothing here, because no hub holds the code that was in the entry.
    fn readable(&self) -> Result<Option<KeptRecoveryCode>, StoreError> {
        match self.read() {
            Err(StoreError::Corrupt) => Ok(None),
            read => read,
        }
    }

    fn read(&self) -> Result<Option<KeptRecoveryCode>, StoreError> {
        let Some(record) = self.record.read()? else {
            return Ok(None);
        };
        let (stage, bytes) = match record.split_first() {
            Some((&OFFERED, bytes)) => (RecoveryStage::Offered, bytes),
            Some((&SETTLED, bytes)) => (RecoveryStage::Settled, bytes),
            _ => return Err(StoreError::Corrupt),
        };
        if bytes.len() != CODE_BYTES {
            return Err(StoreError::Corrupt);
        }
        let mut material = Zeroizing::new([0_u8; CODE_BYTES]);
        material.copy_from_slice(bytes);
        Ok(Some(KeptRecoveryCode {
            code: RecoveryCode(material),
            stage,
        }))
    }

    /// Both stages hold the same code, so an interrupted change loses nothing.
    fn write(&self, code: &RecoveryCode, stage: RecoveryStage) -> Result<(), StoreError> {
        let mut record = Zeroizing::new([0_u8; RECORD_BYTES]);
        record[0] = match stage {
            RecoveryStage::Offered => OFFERED,
            RecoveryStage::Settled => SETTLED,
        };
        record[1..].copy_from_slice(code.0.as_slice());
        self.record.write(record.as_slice())?;
        if self
            .record
            .read()?
            .is_none_or(|stored| stored.as_slice() != record.as_slice())
        {
            return Err(StoreError::WriteFailed);
        }
        Ok(())
    }
}

fn secure_random(bytes: &mut [u8; CODE_BYTES]) -> Result<(), StoreError> {
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(bytes)
        .map_err(|_| StoreError::InvalidKey)
}

#[cfg(test)]
mod tests;
