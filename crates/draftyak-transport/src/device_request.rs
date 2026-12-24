//! One catalogued device request as the only exchange of one pinned connection. The hub closes
//! a connection after its answer, so nothing here is pooled, redirected or sent twice.

use std::{fmt, time::Duration};

use draftyak_protocol::{
    device_api::{self, DEVICE_API_ERRORS, DEVICE_API_ROUTES},
    hub_runtime::{self, HUB_RUNTIME_ROUTES},
    jcs,
    statements::{common, pair_confirm::DeviceCapability},
};
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::{
    Request,
    body::Bytes,
    client::conn::http1::{Builder, SendRequest},
};
use serde::Deserialize;
use zeroize::Zeroizing;

use crate::{
    RefusalCode,
    tls::{Driver, PinnedConnection},
};

const DEADLINE: Duration = Duration::from_secs(15);
const MAX_HEAD_BYTES: usize = 16_384;
const MAX_HEADERS: usize = 32;
const MAX_REFUSAL_BYTES: usize = 1024;
const PARAMETER: &str = "<id>";
/// The hub keeps this answer's connection open and ends the pairing window with it.
const HELD_ROUTE: &str = "pairing-window";
/// Read through [`crate::device_events`], never as a request.
const STREAM_ROUTE: &str = "events";

/// The hub's own typed refusal of a request it understood.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DeviceRefusal {
    code: &'static str,
    status: u16,
}
impl DeviceRefusal {
    pub fn code(self) -> &'static str {
        self.code
    }
    pub fn status(self) -> u16 {
        self.status
    }
    fn read(status: u16, body: &[u8]) -> Option<Self> {
        let code = if device_api::check_api_error_bytes(body, status) {
            let value = jcs::parse_strict(body).ok()?;
            DEVICE_API_ERRORS
                .iter()
                .find(|(code, _)| value["code"] == *code)
                .map(|(code, _)| *code)?
        } else if status == 403 {
            RefusalCode::read(body).ok()?.code()
        } else {
            return None;
        };
        Some(Self { code, status })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExchangeError {
    /// Outside the contract. Nothing was sent.
    InvalidRequest,
    /// The connection ended without a complete answer: the request may have taken effect.
    Unanswered,
    /// No complete answer before the deadline: the request may have taken effect.
    TimedOut,
    /// An answer outside the contract: the request may have taken effect.
    InvalidAnswer,
    Refused(DeviceRefusal),
}
impl ExchangeError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRequest => "HUB_REQUEST_INVALID",
            Self::Unanswered => "HUB_UNANSWERED",
            Self::TimedOut => "HUB_TIMED_OUT",
            Self::InvalidAnswer => "HUB_ANSWER_INVALID",
            Self::Refused(refusal) => refusal.code(),
        }
    }
}
impl fmt::Display for ExchangeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidRequest => "request is outside the device contract",
            Self::Unanswered => "hub connection ended before its answer",
            Self::TimedOut => "hub answer deadline exceeded",
            Self::InvalidAnswer => "hub answer is outside the device contract",
            Self::Refused(refusal) => refusal.code(),
        })
    }
}
impl std::error::Error for ExchangeError {}

#[derive(Clone, Copy)]
enum Catalogue {
    Device,
    Runtime,
}
#[derive(Clone, Copy)]
struct Route {
    catalogue: Catalogue,
    id: &'static str,
    method: &'static str,
    path: &'static str,
    response_bytes: usize,
}
impl Route {
    fn find(name: &str) -> Option<Self> {
        let device = DEVICE_API_ROUTES
            .iter()
            .filter(|route| route.id != STREAM_ROUTE)
            .map(|route| Self {
                catalogue: Catalogue::Device,
                id: route.id,
                method: route.method,
                path: route.path,
                response_bytes: route.response_bytes,
            });
        let runtime = HUB_RUNTIME_ROUTES.iter().map(|route| Self {
            catalogue: Catalogue::Runtime,
            id: route.id,
            method: route.method,
            path: route.path,
            response_bytes: route.response_bytes,
        });
        device.chain(runtime).find(|route| route.id == name)
    }
    fn takes(self, body: Option<&[u8]>) -> bool {
        match self.catalogue {
            Catalogue::Device => device_api::check_route_request_bytes(self.id, body),
            Catalogue::Runtime => hub_runtime::check_route_request_bytes(self.id, body),
        }
    }
    fn answers(self, body: &[u8]) -> bool {
        match self.catalogue {
            Catalogue::Device => device_api::check_route_response_bytes(self.id, body),
            Catalogue::Runtime => hub_runtime::check_route_response_bytes(self.id, body),
        }
    }
}

/// A request that the device contract admits, ready to send once or again on a new connection.
#[derive(Clone)]
pub struct DeviceRequest {
    route: Route,
    id: Option<String>,
    body: Option<Zeroizing<Vec<u8>>>,
}
impl fmt::Debug for DeviceRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceRequest")
            .field("route", &self.route.id)
            .finish_non_exhaustive()
    }
}
impl DeviceRequest {
    /// `route` is a name in the device or hub-runtime catalogue. `id` fills the path's one
    /// parameter and is refused where the path has none.
    pub fn new(route: &str, id: Option<&str>, body: Option<&[u8]>) -> Result<Self, ExchangeError> {
        let route = Route::find(route).ok_or(ExchangeError::InvalidRequest)?;
        if id.is_some() != route.path.contains(PARAMETER)
            || !id.is_none_or(common::id)
            || !route.takes(body)
        {
            return Err(ExchangeError::InvalidRequest);
        }
        Ok(Self {
            route,
            id: id.map(str::to_owned),
            body: body.map(|bytes| Zeroizing::new(bytes.to_vec())),
        })
    }
    pub fn route(&self) -> &'static str {
        self.route.id
    }

    /// Sends the request once and returns the answer only when it keeps the route's contract.
    pub async fn send(&self, connection: PinnedConnection) -> Result<DeviceAnswer, ExchangeError> {
        let (stream, authority) = connection.into_stream();
        let target = match &self.id {
            Some(id) => self.route.path.replace(PARAMETER, id),
            None => self.route.path.to_owned(),
        };
        let mut request = Request::builder()
            .method(self.route.method)
            .uri(target)
            .header("host", authority);
        let mut body = Bytes::new();
        if let Some(bytes) = &self.body {
            request = request.header("content-type", "application/json");
            body = Bytes::from_owner(bytes.clone());
        }
        let request = request
            .body(Full::new(body))
            .map_err(|_| ExchangeError::InvalidRequest)?;
        let mut driver = Driver::idle();
        let result = tokio::time::timeout(DEADLINE, async {
            let (mut sender, connection) = Builder::new()
                .max_buf_size(MAX_HEAD_BYTES)
                .max_headers(MAX_HEADERS)
                .handshake(hyper_util::rt::TokioIo::new(stream))
                .await
                .map_err(|_| ExchangeError::Unanswered)?;
            driver.run(async move {
                let _ = connection.await;
            });
            let response = sender.send_request(request).await.map_err(|error| {
                if error.is_parse() {
                    ExchangeError::InvalidAnswer
                } else {
                    ExchangeError::Unanswered
                }
            })?;
            let status = response.status().as_u16();
            let limit = if status == 200 {
                self.route.response_bytes
            } else {
                MAX_REFUSAL_BYTES
            };
            let bytes = Limited::new(response.into_body(), limit)
                .collect()
                .await
                .map_err(|error| {
                    if error.is::<LengthLimitError>() {
                        ExchangeError::InvalidAnswer
                    } else {
                        ExchangeError::Unanswered
                    }
                })?
                .to_bytes();
            let body = Zeroizing::new(bytes.to_vec());
            self.accept(status, &body)?;
            Ok((sender, body))
        })
        .await
        .unwrap_or(Err(ExchangeError::TimedOut));
        match result {
            Ok((sender, body)) if self.route.id == HELD_ROUTE => Ok(DeviceAnswer {
                body,
                connection: Some(HeldConnection {
                    _sender: sender,
                    driver,
                }),
            }),
            Ok((_, body)) => {
                driver.close().await;
                Ok(DeviceAnswer {
                    body,
                    connection: None,
                })
            }
            Err(error) => {
                driver.close().await;
                Err(error)
            }
        }
    }

    fn accept(&self, status: u16, body: &[u8]) -> Result<(), ExchangeError> {
        if status != 200 {
            return Err(DeviceRefusal::read(status, body)
                .map_or(ExchangeError::InvalidAnswer, ExchangeError::Refused));
        }
        // An answer about another item must not pass for the one that was asked about.
        let same_item = self
            .id
            .as_ref()
            .is_none_or(|id| jcs::parse_strict(body).is_ok_and(|value| value["id"] == id.as_str()));
        if !self.route.answers(body) || !same_item {
            return Err(ExchangeError::InvalidAnswer);
        }
        Ok(())
    }
}

/// The connection behind an opened pairing window. The hub ends the window with it, so its owner
/// keeps this for as long as the window is needed; dropping it closes the window.
pub struct HeldConnection {
    _sender: SendRequest<Full<Bytes>>,
    driver: Driver,
}
impl fmt::Debug for HeldConnection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("HeldConnection([redacted])")
    }
}
impl HeldConnection {
    /// Completes once the hub or the network has ended the connection.
    pub async fn closed(&mut self) {
        self.driver.finished().await;
    }
    /// Ends the connection, and returns when it is gone.
    pub async fn end(mut self) {
        self.driver.close().await;
    }
}

/// The contract-checked body of the hub's answer.
pub struct DeviceAnswer {
    body: Zeroizing<Vec<u8>>,
    connection: Option<HeldConnection>,
}
impl fmt::Debug for DeviceAnswer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DeviceAnswer([redacted])")
    }
}
impl DeviceAnswer {
    pub fn body(&self) -> &[u8] {
        &self.body
    }
    /// Only a `pairing-window` answer has one. It closes with the answer unless it is taken.
    pub fn take_connection(&mut self) -> Option<HeldConnection> {
        self.connection.take()
    }
}

/// What the hub knows about this device, from a `status` or `bootstrap` answer.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceStatus {
    pub device_id: String,
    pub epoch: u64,
    pub confirmed: bool,
    pub capabilities: Vec<DeviceCapability>,
    pub test_upstreams: bool,
}
impl DeviceStatus {
    pub fn read(answer: &DeviceAnswer) -> Option<Self> {
        device_api::check_route_response_bytes("status", &answer.body)
            .then(|| serde_json::from_slice(&answer.body).ok())
            .flatten()
    }
}
