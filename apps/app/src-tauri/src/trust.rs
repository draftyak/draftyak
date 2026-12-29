//! The hub this profile trusts right now. Every use of the device's keys is admitted here. A new
//! hub key, and forgetting the hub, end the uses that were admitted before.

use std::{
    fmt,
    future::poll_fn,
    panic::{AssertUnwindSafe, catch_unwind},
    pin::pin,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    task::Poll,
};

use draftyak_transport::{
    device_request::DeviceStatus,
    key_store::{
        HubKeyRotation, HubPairing, PairedHub, RotationError, SigningError, StoreError,
        StoredIdentity,
    },
    statements::{PreparedStatement, SignedStatement},
};
use tokio::sync::{Mutex as Turns, OwnedMutexGuard, watch};

use crate::{
    device_store::DeviceStore,
    forget::{ForgetSubject, Mark},
};

/// The hub accepted a claim of this launch, but the pairing broke off before the hub knew this
/// device. Only the next start of the app has another secret to claim with.
pub const NEEDS_NEXT_LAUNCH: &str = "HUB_PAIRING_NEEDS_RESTART";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TrustError {
    NotPaired,
    AlreadyPaired,
    /// The trusted hub changed or was forgotten while this use was running.
    Changed,
    /// Forgetting has begun and must be finished before anything else.
    Forgetting,
    /// Forgetting didn't begin, because a restart in between would have found a paired hub.
    NotRecorded,
    /// The paired hub reported another device than the one pairing recorded.
    OtherDevice,
    /// The paired hub reported an earlier epoch than before: its data went back.
    EarlierEpoch,
    Store(StoreError),
    Rotation(RotationError),
    Signing(SigningError),
}
impl TrustError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotPaired => "HUB_NOT_PAIRED",
            Self::AlreadyPaired => "HUB_ALREADY_PAIRED",
            Self::Changed => "HUB_TRUST_CHANGED",
            Self::Forgetting => "HUB_FORGET_UNFINISHED",
            Self::NotRecorded => "HUB_FORGET_NOT_RECORDED",
            Self::OtherDevice => "HUB_OTHER_DEVICE",
            Self::EarlierEpoch => "HUB_EARLIER_EPOCH",
            Self::Store(error) => error.code(),
            Self::Rotation(error) => error.code(),
            Self::Signing(error) => error.code(),
        }
    }
}
impl fmt::Display for TrustError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotPaired => f.write_str("no paired hub"),
            Self::AlreadyPaired => f.write_str("a hub is already paired"),
            Self::Changed => f.write_str("the paired hub changed"),
            Self::Forgetting => f.write_str("the paired hub is being forgotten"),
            Self::NotRecorded => f.write_str("forgetting the paired hub can't be recorded"),
            Self::OtherDevice => f.write_str("the hub reported another device"),
            Self::EarlierEpoch => f.write_str("the hub reported an earlier epoch"),
            Self::Store(error) => error.fmt(f),
            Self::Rotation(error) => error.fmt(f),
            Self::Signing(error) => error.fmt(f),
        }
    }
}
impl std::error::Error for TrustError {}
impl From<StoreError> for TrustError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::AlreadyExists => Self::AlreadyPaired,
            error => Self::Store(error),
        }
    }
}
impl From<RotationError> for TrustError {
    fn from(error: RotationError) -> Self {
        match error {
            RotationError::Store(error) => error.into(),
            RotationError::NotPaired => Self::NotPaired,
            error => Self::Rotation(error),
        }
    }
}

/// What a window may show about the paired hub: never a key, a pin, an address or a device ID.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HubStanding {
    /// The hub's public `DYK-` fingerprint.
    Paired(String),
    Unpaired,
    Unavailable(TrustError),
}

/// What the trusted hub last said about this device.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeviceReport {
    /// The owner has to confirm this device, for the first time or again.
    Unconfirmed,
    Confirmed,
    /// The hub no longer knows this device as pairing recorded it, or proves another key.
    Changed,
}

pub(crate) enum Trusted {
    Hub(Arc<PairedHub>),
    Nobody,
    /// The stored record's state is not known, so nothing is admitted until it reads again.
    Unknown(StoreError),
    Forgetting,
}
impl Trusted {
    fn hub(&self) -> Result<Arc<PairedHub>, TrustError> {
        match self {
            Self::Hub(hub) => Ok(hub.clone()),
            Self::Nobody => Err(TrustError::NotPaired),
            Self::Unknown(error) => Err(TrustError::Store(*error)),
            Self::Forgetting => Err(TrustError::Forgetting),
        }
    }
}

/// A cheap handle on one profile's trust. All clones share it.
#[derive(Clone)]
pub struct HubTrust(Arc<Shared>);
impl fmt::Debug for HubTrust {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubTrust([redacted])")
    }
}
pub(crate) struct Shared {
    pub(crate) store: DeviceStore,
    trusted: Mutex<Trusted>,
    /// Counts the ends of trust. Every admitted use holds a receiver, so the channel is closed
    /// exactly while there is none.
    ended: watch::Sender<u64>,
    /// Belongs to the trusted hub and ends with the trust in it.
    report: Mutex<Option<DeviceReport>>,
    /// Counts the reasons to ask the hub for that again.
    doubts: watch::Sender<u64>,
    /// Counts the changes of `trusted` and `report`. Unlike `ended`, anyone may wait on it.
    changed: watch::Sender<u64>,
    /// Store changes run one at a time and to their end.
    turns: Arc<Turns<()>>,
}

impl Shared {
    fn trusted(&self) -> MutexGuard<'_, Trusted> {
        self.trusted.lock().unwrap_or_else(PoisonError::into_inner)
    }
    fn report(&self) -> MutexGuard<'_, Option<DeviceReport>> {
        self.report.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// Shows `next` to later uses, and ends the earlier ones unless it is the same hub key.
    pub(crate) fn publish(&self, next: Trusted) {
        let mut trusted = self.trusted();
        let same_key = matches!((&*trusted, &next), (Trusted::Hub(old), Trusted::Hub(new))
            if old.identity().hub_pin() == new.identity().hub_pin()
                && old.identity().transport_spki_hash() == new.identity().transport_spki_hash());
        *trusted = next;
        if !same_key {
            *self.report() = None;
            self.doubts.send_modify(|doubts| *doubts += 1);
            self.ended.send_modify(|ends| *ends += 1);
        }
        self.changed.send_modify(|changes| *changes += 1);
    }
    fn publish_stored(&self) -> Result<(), TrustError> {
        let stored = match self.store.mark().map_or(Ok(false), Mark::stands) {
            Ok(true) => {
                self.publish(Trusted::Forgetting);
                return Err(TrustError::Forgetting);
            }
            Ok(false) => self.store.paired_hub(),
            Err(error) => Err(error),
        };
        let (next, result) = match stored {
            Ok(Some(hub)) => (Trusted::Hub(Arc::new(hub)), Ok(())),
            Ok(None) => (Trusted::Nobody, Ok(())),
            Err(error) => (Trusted::Unknown(error), Err(TrustError::Store(error))),
        };
        self.publish(next);
        result
    }
    /// Shows a change once it is stored. After a failure the record is read again, because the
    /// write may have landed; while it cannot be read, nothing is admitted.
    fn settle<E: Into<TrustError>>(&self, stored: Result<PairedHub, E>) -> Result<(), TrustError> {
        match stored {
            Ok(hub) => {
                self.publish(Trusted::Hub(Arc::new(hub)));
                Ok(())
            }
            Err(error) => {
                let _ = self.publish_stored();
                Err(error.into())
            }
        }
    }
    /// Admits nothing after a change that stopped at an unknown point, until its outcome is read
    /// again. A hub that is being forgotten stays so.
    fn break_off(&self) -> TrustError {
        let error = StoreError::Unavailable;
        if !matches!(self.hub(), Err(TrustError::Forgetting)) {
            self.publish(Trusted::Unknown(error));
        }
        TrustError::Store(error)
    }
    fn hub(&self) -> Result<Arc<PairedHub>, TrustError> {
        self.trusted().hub()
    }
    fn require_nobody(&self) -> Result<(), TrustError> {
        match self.hub() {
            Ok(_) => Err(TrustError::AlreadyPaired),
            Err(TrustError::NotPaired) => Ok(()),
            Err(error) => Err(error),
        }
    }
}

impl HubTrust {
    /// Reads the profile's record. A store that cannot be read leaves a trust that admits
    /// nothing and says why; [`Self::reload`] tries again.
    pub async fn open(store: DeviceStore) -> Self {
        let trust = Self(Arc::new(Shared {
            store,
            trusted: Mutex::new(Trusted::Unknown(StoreError::Unavailable)),
            ended: watch::Sender::new(0),
            report: Mutex::new(None),
            doubts: watch::Sender::new(0),
            changed: watch::Sender::new(0),
            turns: Arc::default(),
        }));
        let _ = trust.reload().await;
        trust
    }

    pub async fn reload(&self) -> Result<(), TrustError> {
        self.change(|shared| match shared.hub() {
            Err(TrustError::Forgetting) => Err(TrustError::Forgetting),
            _ => shared.publish_stored(),
        })
        .await
    }

    pub fn standing(&self) -> HubStanding {
        match self.0.hub() {
            Ok(hub) => HubStanding::Paired(hub.hub_id()),
            Err(TrustError::NotPaired) => HubStanding::Unpaired,
            Err(error) => HubStanding::Unavailable(error),
        }
    }

    /// Whether the paired hub runs on this computer, or `None` while none is paired. The pairing with
    /// any other hub keeps the addresses of that one.
    pub fn is_paired_here(&self) -> Option<bool> {
        let hub = self.0.hub().ok()?;
        Some(hub.pairing().addresses().is_empty())
    }

    /// What the paired hub last said about this device, or `None` while it hasn't been asked.
    pub fn device(&self) -> Option<DeviceReport> {
        *self.0.report()
    }

    /// Wakes its owner after each change of [`Self::standing`] and [`Self::device`].
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.0.changed.subscribe()
    }

    /// Wakes its owner when the hub has to be asked about this device again: after each
    /// [`Self::doubt`] and whenever another hub, or none, is trusted.
    pub fn doubts(&self) -> watch::Receiver<u64> {
        self.0.doubts.subscribe()
    }

    /// Says that what the hub last said about this device may no longer hold.
    pub(crate) fn doubt(&self) {
        self.0.doubts.send_modify(|doubts| *doubts += 1);
    }

    /// Keeps what a hub said to the use that was admitted `at` this count, unless the trust in that
    /// hub ended since.
    pub(crate) fn learn(&self, at: u64, report: DeviceReport) {
        let trusted = self.0.trusted();
        if *self.0.ended.borrow() != at || self.0.report().replace(report) == Some(report) {
            return;
        }
        drop(trusted);
        self.0.changed.send_modify(|changes| *changes += 1);
    }

    /// What forgetting would end now, or `None` while no hub is paired.
    pub fn forget_subject(&self) -> Option<ForgetSubject> {
        match &*self.0.trusted() {
            Trusted::Hub(hub) => Some(ForgetSubject::of(hub)),
            Trusted::Nobody => None,
            Trusted::Unknown(error) => Some(ForgetSubject::Unreadable(*error)),
            Trusted::Forgetting => Some(ForgetSubject::Unfinished),
        }
    }

    /// Makes this device's keys for one pairing attempt with the hub that `hub_pin` names, after
    /// the owner agreed to pair. A paired profile refuses: it forgets its hub first.
    pub async fn begin_pairing(&self, hub_pin: [u8; 32]) -> Result<StoredIdentity, TrustError> {
        self.change(move |shared| {
            shared.require_nobody()?;
            Ok(shared.store.native().prepare_identity(hub_pin)?)
        })
        .await
    }

    /// The keys of a pairing with the hub that `hub_pin` names that never got to
    /// [`Self::complete_pairing`]. That hub may know this device by them already.
    pub async fn unfinished_pairing(
        &self,
        hub_pin: [u8; 32],
    ) -> Result<Option<StoredIdentity>, TrustError> {
        self.change(move |shared| {
            shared.require_nobody()?;
            Ok(shared.store.unfinished(hub_pin)?)
        })
        .await
    }

    /// Stores what the hub confirmed for the keys of [`Self::begin_pairing`], and trusts it.
    pub async fn complete_pairing(
        &self,
        attempted: StoredIdentity,
        pairing: HubPairing,
    ) -> Result<(), TrustError> {
        self.change(move |shared| {
            shared.require_nobody()?;
            shared.settle(shared.store.native().complete_pairing(&attempted, &pairing))
        })
        .await
    }

    /// Trusts the successor key that `notice` proves, once it is stored, and ends every use of
    /// the outgoing key. A refused notice changes nothing.
    pub async fn accept_rotation(&self, notice: HubKeyRotation) -> Result<(), TrustError> {
        // A forged notice is refused here, before it can cost a store call.
        let hub = self.0.hub()?;
        notice.verify(&hub)?;
        self.change(move |shared| {
            shared.hub()?;
            shared.settle(shared.store.native().accept_rotation(&notice))
        })
        .await
    }

    /// Takes in what the hub that `admission` names said about this device. A later epoch is
    /// stored before anything is signed for it.
    pub(crate) async fn observe(
        &self,
        admission: Admission,
        status: &DeviceStatus,
    ) -> Result<(), TrustError> {
        let pairing = admission.hub().pairing();
        if status.device_id != pairing.device_id() {
            return Err(TrustError::OtherDevice);
        }
        if status.epoch < pairing.epoch() {
            return Err(TrustError::EarlierEpoch);
        }
        if status.epoch == pairing.epoch() {
            return Ok(());
        }
        let (epoch, pin) = (status.epoch, admission.hub().identity().hub_pin());
        // Forgetting holds the turn while it waits for admissions, so none may wait for a turn.
        drop(admission);
        self.change(move |shared| {
            let hub = shared.hub()?;
            if hub.identity().hub_pin() != pin {
                return Err(TrustError::Changed);
            }
            if hub.pairing().epoch() >= epoch {
                return Ok(());
            }
            shared.settle(shared.store.native().advance_epoch(&hub, epoch))
        })
        .await
    }

    /// Signs a reviewed statement with this device's stored approval key, and only when it
    /// names the trusted hub, this device and the current epoch.
    pub fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, TrustError> {
        self.admit()?
            .hub()
            .sign(statement)
            .map_err(TrustError::Signing)
    }

    pub(crate) fn admit(&self) -> Result<Admission, TrustError> {
        // Held until the count is read, so that a use never outlives a change it did not see.
        let trusted = self.0.trusted();
        let hub = trusted.hub()?;
        let ended = self.0.ended.subscribe();
        let at = *ended.borrow();
        drop(trusted);
        Ok(Admission { hub, ended, at })
    }

    pub(crate) async fn turn(&self) -> OwnedMutexGuard<()> {
        self.0.turns.clone().lock_owned().await
    }

    /// Stops admitting and ends the running uses. Completes when the last of them is gone.
    pub(crate) async fn fence(&self, _turn: &OwnedMutexGuard<()>) {
        self.0.publish(Trusted::Forgetting);
        self.0.ended.closed().await;
    }

    async fn change<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Shared) -> Result<T, TrustError> + Send + 'static,
    ) -> Result<T, TrustError> {
        let turn = self.turn().await;
        self.finish(turn, work).await
    }

    /// Runs one store change to its end, even when its caller stops waiting for it.
    pub(crate) async fn finish<T: Send + 'static>(
        &self,
        turn: OwnedMutexGuard<()>,
        work: impl FnOnce(&Shared) -> Result<T, TrustError> + Send + 'static,
    ) -> Result<T, TrustError> {
        self.step(turn, work).await.map(|(done, _turn)| done)
    }

    /// As [`Self::finish`], but gives the turn back for the step that follows.
    pub(crate) async fn step<T: Send + 'static>(
        &self,
        turn: OwnedMutexGuard<()>,
        work: impl FnOnce(&Shared) -> Result<T, TrustError> + Send + 'static,
    ) -> Result<(T, OwnedMutexGuard<()>), TrustError> {
        let shared = self.0.clone();
        tokio::task::spawn_blocking(move || {
            catch_unwind(AssertUnwindSafe(|| work(&shared)))
                .unwrap_or_else(|_| Err(shared.break_off()))
                .map(|done| (done, turn))
        })
        .await
        .unwrap_or(Err(TrustError::Store(StoreError::Unavailable)))
    }
}

/// One admitted use of the trusted hub. It must end soon after [`Self::run`] says so: forgetting
/// waits for every admission.
pub(crate) struct Admission {
    hub: Arc<PairedHub>,
    ended: watch::Receiver<u64>,
    at: u64,
}
impl Admission {
    pub(crate) fn hub(&self) -> &PairedHub {
        &self.hub
    }
    /// For [`HubTrust::learn`].
    pub(crate) fn at(&self) -> u64 {
        self.at
    }
    /// Runs `work` only while its hub stays trusted. After that, `work` is dropped and its
    /// result, if any, is not returned.
    pub(crate) async fn run<T>(&self, work: impl Future<Output = T>) -> Result<T, TrustError> {
        let mut ended = self.ended.clone();
        let mut ended = pin!(ended.wait_for(|ends| *ends != self.at));
        let mut work = pin!(work);
        poll_fn(|context| {
            if ended.as_mut().poll(context).is_ready() {
                return Poll::Ready(Err(TrustError::Changed));
            }
            work.as_mut().poll(context).map(Ok)
        })
        .await
    }
}

#[cfg(test)]
mod tests;
