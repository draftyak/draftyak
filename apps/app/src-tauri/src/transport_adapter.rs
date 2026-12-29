//! Requests and events for the paired hub. Each connection has one owner, completes only with
//! the trusted hub key and ends with the trust it was opened under. Nothing is sent twice.

use std::{
    fmt,
    net::SocketAddr,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use draftyak_transport::{
    device_events::{DeviceEvent, DeviceEvents, EventsError},
    device_request::{
        DeviceAnswer, DeviceRead, DeviceRequest, DeviceStatus, ExchangeError, HeldConnection,
        RawAnswer,
    },
    key_store::PairedHub,
    tls::{DialError, PinnedConnection},
};
use tokio::{sync::Semaphore, time::Instant};

use crate::trust::{Admission, DeviceReport, HubTrust, TrustError};

/// Shared equally by the hub's addresses, so that dead ones cannot starve a working one.
const CONNECTING: Duration = Duration::from_secs(25);
/// Requests on the wire at once. Later ones wait, and stop waiting when the trust ends.
const EXCHANGES: usize = 8;
/// The hub's own limit on a pairing window. Its end can get lost with the network, so it also
/// counts here.
const PAIRING_WINDOW: Duration = Duration::from_secs(5 * 60);
/// The status of the hub's answer `FORBIDDEN`.
const FORBIDDEN: u16 = 403;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HubError {
    /// No address is known: a local hub has not started.
    NoAddress,
    /// Something answered at the hub's address without the trusted key.
    WrongHub,
    /// As [`Self::WrongHub`], but the hub was last reached at another of its addresses. This one may
    /// belong to another network by now, so the hub counts as out of reach.
    Stranger,
    Unreachable,
    Trust(TrustError),
    Exchange(ExchangeError),
    Events(EventsError),
}
impl HubError {
    pub fn code(self) -> &'static str {
        match self {
            Self::NoAddress => "HUB_ADDRESS_UNKNOWN",
            Self::WrongHub | Self::Stranger => "HUB_IDENTITY_MISMATCH",
            Self::Unreachable => "HUB_UNREACHABLE",
            Self::Trust(error) => error.code(),
            Self::Exchange(error) => error.code(),
            Self::Events(error) => error.code(),
        }
    }
    /// Whether the hub may have acted on the failed request. Its effect must then be read back
    /// before anything like it is sent again.
    pub fn may_have_applied(self) -> bool {
        match self {
            Self::Trust(TrustError::Changed)
            | Self::Exchange(
                ExchangeError::Unanswered | ExchangeError::TimedOut | ExchangeError::InvalidAnswer,
            ) => true,
            // The hub also answers this when its own deadline passes while it is still working.
            Self::Exchange(ExchangeError::Refused(refusal)) => refusal.code() == "UNAVAILABLE",
            _ => false,
        }
    }
    /// Whether the hub may have turned this device away because it no longer knows it. A missing
    /// capability gets the same answer, so only [`HubClient::status`] can tell.
    fn doubts_device(self) -> bool {
        // A refused stream has no code.
        self.is_forbidden() || matches!(self, Self::WrongHub | Self::Events(EventsError::Refused))
    }
    fn is_forbidden(self) -> bool {
        matches!(self, Self::Exchange(ExchangeError::Refused(refusal))
            if refusal.code() == "FORBIDDEN")
    }
}
impl fmt::Display for HubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoAddress => f.write_str("hub address not known"),
            Self::WrongHub | Self::Stranger => {
                f.write_str("another hub answered at the paired hub's address")
            }
            Self::Unreachable => f.write_str("hub not reachable"),
            Self::Trust(error) => error.fmt(f),
            Self::Exchange(error) => error.fmt(f),
            Self::Events(error) => error.fmt(f),
        }
    }
}
impl std::error::Error for HubError {}
impl From<TrustError> for HubError {
    fn from(error: TrustError) -> Self {
        Self::Trust(error)
    }
}

#[derive(Default)]
struct Route {
    local: Option<SocketAddr>,
    last: Option<String>,
}

/// A cheap handle for one profile's hub. All clones share its trust, route and request limit.
#[derive(Clone)]
pub struct HubClient {
    trust: HubTrust,
    route: Arc<Mutex<Route>>,
    exchanges: Arc<Semaphore>,
}
impl fmt::Debug for HubClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubClient([redacted])")
    }
}
impl HubClient {
    pub fn new(trust: HubTrust) -> Self {
        Self {
            trust,
            route: Arc::default(),
            exchanges: Arc::new(Semaphore::new(EXCHANGES)),
        }
    }
    pub fn trust(&self) -> &HubTrust {
        &self.trust
    }

    /// Where the supervised local hub listens since its last start, or `None` while it is
    /// stopped. It takes the place of the addresses from pairing. An address outside this
    /// machine is refused and leaves none.
    pub fn set_local_address(&self, address: Option<SocketAddr>) -> Result<(), HubError> {
        let local = address.filter(|address| address.ip().is_loopback());
        self.route().local = local;
        if local == address {
            Ok(())
        } else {
            Err(HubError::NoAddress)
        }
    }

    /// Sends one request and returns its contract-checked answer.
    pub async fn request(&self, request: &DeviceRequest) -> Result<HubAnswer, HubError> {
        let admission = self.trust.admit()?;
        let answered = self.exchange(&admission, request).await;
        let mut answer = answered.inspect_err(|error| self.heed(*error))?;
        let window = answer.take_connection().map(|connection| Window {
            connection,
            admission,
            until: Instant::now() + PAIRING_WINDOW,
        });
        Ok(HubAnswer { answer, window })
    }

    /// Asks the hub what it knows about this device, and stores a later epoch it reports. The
    /// trust keeps what was learned as [`HubTrust::device`].
    pub async fn status(&self) -> Result<DeviceStatus, HubError> {
        let request = DeviceRequest::new("status", None, None).map_err(HubError::Exchange)?;
        let admission = self.trust.admit()?;
        let at = admission.at();
        let answered = self.read_status(admission, &request).await;
        if let Some(report) = device_report(&answered) {
            self.trust.learn(at, report);
        }
        answered
    }

    /// Reads a path that the catalogues lack, for an optional module. The answer is unchecked.
    pub async fn read(&self, read: &DeviceRead) -> Result<RawAnswer, HubError> {
        let admission = self.trust.admit()?;
        let answered = admission
            .run(async {
                let _permit = self.exchanges.acquire().await;
                let connection = self.connect(admission.hub()).await?;
                read.send(connection).await.map_err(HubError::Exchange)
            })
            .await?;
        match &answered {
            // Here a refusal is an answer.
            Ok(answer) if answer.status == FORBIDDEN => self.trust.doubt(),
            Ok(_) => {}
            Err(error) => self.heed(*error),
        }
        answered
    }

    async fn read_status(
        &self,
        admission: Admission,
        request: &DeviceRequest,
    ) -> Result<DeviceStatus, HubError> {
        let answer = self.exchange(&admission, request).await?;
        let status =
            DeviceStatus::read(&answer).ok_or(HubError::Exchange(ExchangeError::InvalidAnswer))?;
        self.trust.observe(admission, &status).await?;
        Ok(status)
    }

    /// Opens the event stream after `cursor`, or from now on without one.
    pub async fn events(&self, cursor: Option<&str>) -> Result<HubEvents, HubError> {
        let admission = self.trust.admit()?;
        let opened = admission
            .run(async {
                let connection = self.connect(admission.hub()).await?;
                DeviceEvents::open(connection, cursor)
                    .await
                    .map_err(HubError::Events)
            })
            .await?;
        let events = opened.inspect_err(|error| self.heed(*error))?;
        Ok(HubEvents(Some((events, admission))))
    }

    fn heed(&self, error: HubError) {
        if error.doubts_device() {
            self.trust.doubt();
        }
    }

    async fn exchange(
        &self,
        admission: &Admission,
        request: &DeviceRequest,
    ) -> Result<DeviceAnswer, HubError> {
        admission
            .run(async {
                let _permit = self.exchanges.acquire().await;
                let connection = self.connect(admission.hub()).await?;
                request.send(connection).await.map_err(HubError::Exchange)
            })
            .await?
    }

    async fn connect(&self, hub: &PairedHub) -> Result<PinnedConnection, HubError> {
        let addresses = self.addresses(hub);
        let share = CONNECTING / u32::try_from(addresses.len().max(1)).unwrap_or(1);
        let last = self.route().last.clone();
        let last = last.filter(|last| addresses.contains(last));
        let mut failure = HubError::NoAddress;
        for address in addresses {
            match tokio::time::timeout(share, hub.connect(&address)).await {
                Ok(Ok(connection)) => {
                    self.route().last = Some(address);
                    return Ok(connection);
                }
                Ok(Err(DialError::WrongHub)) if failure != HubError::WrongHub => {
                    let elsewhere = last.as_ref().is_some_and(|last| *last != address);
                    failure = if elsewhere {
                        HubError::Stranger
                    } else {
                        HubError::WrongHub
                    };
                }
                _ if failure == HubError::NoAddress => failure = HubError::Unreachable,
                _ => {}
            }
        }
        Err(failure)
    }

    /// The address that worked last comes first.
    fn addresses(&self, hub: &PairedHub) -> Vec<String> {
        let route = self.route();
        if let Some(local) = route.local {
            return vec![local.to_string()];
        }
        let mut addresses = hub.pairing().addresses().to_vec();
        addresses.sort_by_key(|address| route.last.as_ref() != Some(address));
        addresses
    }

    fn route(&self) -> MutexGuard<'_, Route> {
        self.route.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// What an answer to `status` says about this device. A hub that can't be reached says nothing.
fn device_report(answered: &Result<DeviceStatus, HubError>) -> Option<DeviceReport> {
    match answered {
        Ok(status) if status.confirmed => Some(DeviceReport::Confirmed),
        Ok(_) => Some(DeviceReport::Unconfirmed),
        Err(
            HubError::WrongHub
            | HubError::Trust(TrustError::OtherDevice | TrustError::EarlierEpoch),
        ) => Some(DeviceReport::Changed),
        // Every paired device may ask for its status, so this one isn't paired there any more.
        Err(error) if error.is_forbidden() => Some(DeviceReport::Changed),
        Err(_) => None,
    }
}

/// The hub's answer. An opened pairing window lasts only while this is kept.
pub struct HubAnswer {
    answer: DeviceAnswer,
    window: Option<Window>,
}
struct Window {
    connection: HeldConnection,
    admission: Admission,
    until: Instant,
}
impl fmt::Debug for HubAnswer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubAnswer([redacted])")
    }
}
impl HubAnswer {
    pub fn body(&self) -> &[u8] {
        self.answer.body()
    }
    /// Completes when an opened pairing window is over: at the hub, because its time is up, or
    /// because the trust in the hub ended here. Its owner waits on this for as long as it shows the
    /// window.
    pub async fn closed(&mut self) {
        if let Some(window) = &mut self.window {
            let over = window.admission.run(window.connection.closed());
            let _ = tokio::time::timeout_at(window.until, over).await;
        }
        if let Some(window) = self.window.take() {
            window.connection.end().await;
            drop(window.admission);
        }
    }
}

/// One open event stream. Its owner keeps reading it; it never reopens by itself.
pub struct HubEvents(Option<(DeviceEvents, Admission)>);
impl fmt::Debug for HubEvents {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HubEvents([redacted])")
    }
}
impl HubEvents {
    /// Runs `work` beside the stream. The end of the trust in its hub ends both.
    #[cfg(any(feature = "desktop", feature = "desktop-tests"))]
    pub(crate) async fn during<T>(&mut self, work: impl Future<Output = T>) -> Result<T, HubError> {
        let admission = self.0.as_ref().map(|(_, admission)| admission);
        let result = match admission {
            Some(admission) => admission.run(work).await,
            None => return Ok(work.await),
        };
        if result.is_err() {
            self.0 = None;
        }
        result.map_err(HubError::Trust)
    }

    /// The next event, or `None` once the hub has ended the stream. Cancelling it ends the
    /// stream too.
    pub async fn next(&mut self) -> Result<Option<DeviceEvent>, HubError> {
        let Some(mut stream) = self.0.take() else {
            return Ok(None);
        };
        let (events, admission) = &mut stream;
        let next = match admission.run(events.next()).await {
            Ok(next) => next.map_err(HubError::Events),
            Err(error) => Err(HubError::Trust(error)),
        };
        if matches!(next, Ok(Some(_))) {
            self.0 = Some(stream);
        }
        next
    }
}

#[cfg(test)]
pub(crate) mod tests;
