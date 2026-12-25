//! One device request as the only exchange of one pinned connection: a catalogued one, or a
//! [`DeviceRead`] for native code. The hub closes a connection after its answer, so nothing here
//! is pooled, redirected or sent twice.

use std::{fmt, time::Duration};

use draftyak_protocol::{
    device_api::{self, DEVICE_API_ERRORS, DEVICE_API_ROUTES},
    hub_runtime::{self, HUB_RUNTIME_ROUTES},
    jcs,
    slack_connect::{self, SLACK_CONNECT_ROUTES},
    statements::{common, pair_confirm::DeviceCapability},
};
use http_body_util::{BodyExt, Full, LengthLimitError, Limited};
use hyper::{
    Request,
    body::Bytes,
    client::conn::http1::{Builder, SendRequest},
};
use serde::Deserialize;
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use zeroize::Zeroizing;

use crate::{
    RefusalCode,
    tls::{Driver, PinnedConnection},
};

const DEADLINE: Duration = Duration::from_secs(15);
/// The hub asks Slack about new tokens before it answers, for up to 25 seconds.
const SLACK_DEADLINE: Duration = Duration::from_secs(40);
const MAX_HEAD_BYTES: usize = 16_384;
const MAX_HEADERS: usize = 32;
const MAX_REFUSAL_BYTES: usize = 1024;
/// The most that a [`DeviceRead`] may take in.
pub const MAX_READ_BYTES: usize = 16_384;
const MAX_READ_PATH: usize = 256;
const DEVICE_API: &str = "/device/v1/";
const PARAMETER: &str = "<id>";
/// The hub's limits for one message, by what it carries.
const SMALL_BYTES: usize = 4096;
const LIST_BYTES: usize = 65_536;
const LONG_LIST_BYTES: usize = 262_144;
const RECORDS_BYTES: usize = 1_048_576;
const DRAFT_BYTES: usize = 2_162_688;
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

/// What a parameter of a product route may hold.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParameterForm {
    /// A record's id.
    Id,
    /// Where an older page of mail starts, as the hub named it.
    Cursor,
    /// The number of a draft's revision, or 0 for the place before the first one.
    Revision,
}
impl ParameterForm {
    fn admits(self, value: &str) -> bool {
        let number = |text: &str, digits: usize| {
            (1..=digits).contains(&text.len())
                && text.bytes().all(|byte| byte.is_ascii_digit())
                && (text == "0" || !text.starts_with('0'))
        };
        match self {
            Self::Id => common::id(value),
            Self::Cursor => value
                .split_once('.')
                .is_some_and(|(time, id)| number(time, 16) && common::id(id)),
            Self::Revision => number(value, 15),
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Parameter {
    pub name: &'static str,
    pub form: ParameterForm,
    /// Fills `{name}` in the path. Every other parameter goes into the query, in this order.
    pub in_path: bool,
    pub required: bool,
}
impl Parameter {
    const fn path(name: &'static str) -> Self {
        Self {
            name,
            form: ParameterForm::Id,
            in_path: true,
            required: true,
        }
    }
    const fn query(name: &'static str, form: ParameterForm, required: bool) -> Self {
        Self {
            name,
            form,
            in_path: false,
            required,
        }
    }
}

/// A route of the hub's product API that a paired device may use. Its first parameter takes the
/// `id` of a request and its second one, where there is one, takes `before`.
#[derive(Clone, Copy, Debug)]
pub struct ProductRoute {
    pub id: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub parameters: &'static [Parameter],
    pub request_bytes: usize,
    pub response_bytes: usize,
    /// Where every answer about one item names it: a JSON pointer.
    pub item: Option<&'static str>,
}
impl ProductRoute {
    const fn read(
        id: &'static str,
        path: &'static str,
        parameters: &'static [Parameter],
        response_bytes: usize,
        item: Option<&'static str>,
    ) -> Self {
        Self {
            id,
            method: "GET",
            path,
            parameters,
            request_bytes: 0,
            response_bytes,
            item,
        }
    }
    /// The same route as one that changes something, with a body of at most `request_bytes`.
    const fn change(self, method: &'static str, request_bytes: usize) -> Self {
        Self {
            method,
            request_bytes,
            ..self
        }
    }
    /// The path and query for `id` and `before`, unless one of them is missing, malformed or
    /// without a place here.
    fn target(&self, id: Option<&str>, before: Option<&str>) -> Option<String> {
        let mut path = self.path.to_owned();
        let mut query = String::new();
        let mut values = [id, before].into_iter();
        for parameter in self.parameters {
            let Some(value) = values.next()? else {
                if parameter.required {
                    return None;
                }
                continue;
            };
            if !parameter.form.admits(value) {
                return None;
            }
            if parameter.in_path {
                path = path.replace(&format!("{{{}}}", parameter.name), value);
            } else {
                query.push(if query.is_empty() { '?' } else { '&' });
                query.push_str(parameter.name);
                query.push('=');
                query.push_str(value);
            }
        }
        values.all(|value| value.is_none()).then(|| path + &query)
    }
}
/// Compared with the hub's own descriptors through `tests/fixtures/device-routes.json`, and through
/// `device-routes-awaited.json` beside it for what the hub gets next.
pub const PRODUCT_ROUTES: &[ProductRoute] = &[
    ProductRoute::read(
        "acknowledgeSchedulingNotice",
        "/api/v1/scheduling/notice",
        &[],
        SMALL_BYTES,
        None,
    )
    .change("PUT", 0),
    ProductRoute::read(
        "cancelOutboxItem",
        "/api/v1/scheduling/outbox/{outboxId}/cancel",
        &[Parameter::path("outboxId")],
        SMALL_BYTES,
        Some("/outboxId"),
    )
    .change("POST", 0),
    ProductRoute::read(
        "discardDraft",
        "/api/v1/drafts/{draftId}/discard",
        &[Parameter::path("draftId")],
        DRAFT_BYTES,
        Some("/current/draft/id"),
    )
    .change("POST", SMALL_BYTES),
    ProductRoute::read(
        "getAccount",
        "/api/v1/accounts/{accountId}",
        &[Parameter::path("accountId")],
        RECORDS_BYTES,
        Some("/account/id"),
    ),
    ProductRoute::read(
        "getCurrentDraft",
        "/api/v1/drafts/{draftId}",
        &[Parameter::path("draftId")],
        DRAFT_BYTES,
        Some("/draft/id"),
    ),
    ProductRoute::read(
        "getMessageBody",
        "/api/v1/messages/{messageId}/body",
        &[Parameter::path("messageId")],
        RECORDS_BYTES,
        Some("/messageId"),
    ),
    ProductRoute::read(
        "getOutboxItem",
        "/api/v1/outbox/{outboxId}",
        &[Parameter::path("outboxId")],
        RECORDS_BYTES,
        Some("/id"),
    ),
    ProductRoute::read(
        "getOwnerSettings",
        "/api/v1/settings",
        &[],
        SMALL_BYTES,
        None,
    ),
    ProductRoute::read(
        "getSchedulingNotice",
        "/api/v1/scheduling/notice",
        &[],
        SMALL_BYTES,
        None,
    ),
    ProductRoute::read(
        "listConversationDrafts",
        "/api/v1/drafts",
        &[Parameter::query("conversationId", ParameterForm::Id, true)],
        DRAFT_BYTES,
        Some("/conversationId"),
    ),
    ProductRoute::read("listPlugins", "/api/v1/plugins", &[], LIST_BYTES, None),
    ProductRoute::read(
        "narrowDeviceCapabilities",
        "/api/v1/devices/{deviceId}/capabilities",
        &[Parameter::path("deviceId")],
        1024,
        None,
    )
    .change("PUT", 1024),
    ProductRoute::read(
        "pageAccounts",
        "/api/v1/accounts",
        &[Parameter::query("afterId", ParameterForm::Id, false)],
        RECORDS_BYTES,
        None,
    ),
    ProductRoute::read(
        "pageAudit",
        "/api/v1/audit",
        &[Parameter::query("beforeId", ParameterForm::Id, false)],
        LONG_LIST_BYTES,
        None,
    ),
    ProductRoute::read(
        "pageConversations",
        "/api/v1/conversations",
        &[
            Parameter::query("accountId", ParameterForm::Id, true),
            Parameter::query("before", ParameterForm::Cursor, false),
        ],
        RECORDS_BYTES,
        Some("/accountId"),
    ),
    ProductRoute::read(
        "pageDevices",
        "/api/v1/devices",
        &[Parameter::query("afterId", ParameterForm::Id, false)],
        LIST_BYTES,
        None,
    ),
    ProductRoute::read(
        "pageDraftRevisions",
        "/api/v1/drafts/{draftId}/revisions",
        &[
            Parameter::path("draftId"),
            Parameter::query("afterRev", ParameterForm::Revision, false),
        ],
        DRAFT_BYTES,
        Some("/draftId"),
    ),
    ProductRoute::read(
        "pageMessages",
        "/api/v1/conversations/{conversationId}/messages",
        &[
            Parameter::path("conversationId"),
            Parameter::query("before", ParameterForm::Cursor, false),
        ],
        RECORDS_BYTES,
        Some("/conversationId"),
    ),
    ProductRoute::read(
        "pageOutboxItems",
        "/api/v1/outbox",
        &[
            Parameter::query("accountId", ParameterForm::Id, true),
            Parameter::query("before", ParameterForm::Id, false),
        ],
        RECORDS_BYTES,
        Some("/accountId"),
    ),
    ProductRoute::read(
        "pageScheduledSends",
        "/api/v1/scheduling/outbox",
        &[Parameter::query("afterId", ParameterForm::Id, false)],
        LONG_LIST_BYTES,
        None,
    ),
    ProductRoute::read(
        "putOwnerSettings",
        "/api/v1/settings",
        &[],
        SMALL_BYTES,
        None,
    )
    .change("PUT", SMALL_BYTES),
    // Without an item, because a refusal to send names no draft.
    ProductRoute::read(
        "requestDraftSend",
        "/api/v1/drafts/{draftId}/send-requests",
        &[Parameter::path("draftId")],
        DRAFT_BYTES,
        None,
    )
    .change("POST", 1024),
    ProductRoute::read(
        "saveDraftRevision",
        "/api/v1/drafts/{draftId}/revisions",
        &[Parameter::path("draftId")],
        DRAFT_BYTES,
        Some("/current/draft/id"),
    )
    .change("POST", RECORDS_BYTES),
    ProductRoute::read(
        "startReplyDraft",
        "/api/v1/messages/{messageId}/drafts",
        &[Parameter::path("messageId")],
        DRAFT_BYTES,
        Some("/messageId"),
    )
    .change("POST", SMALL_BYTES),
    ProductRoute::read(
        "stopAutoDraft",
        "/api/v1/policy/auto-draft/{accountId}/stop",
        &[Parameter::path("accountId")],
        SMALL_BYTES,
        None,
    )
    .change("POST", 0),
    ProductRoute::read(
        "withdrawProvider",
        "/api/v1/policy/providers/{accountId}/{instanceId}/withdraw",
        &[Parameter::path("accountId"), Parameter::path("instanceId")],
        SMALL_BYTES,
        None,
    )
    .change("POST", 0),
];
fn is_object(bytes: &[u8]) -> bool {
    jcs::parse_strict(bytes).is_ok_and(|value| value.is_object())
}

#[derive(Clone, Copy)]
enum Catalogue {
    Device,
    Runtime,
    Slack,
    Product { request_bytes: usize },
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
        let slack = SLACK_CONNECT_ROUTES.iter().map(|route| Self {
            catalogue: Catalogue::Slack,
            id: route.id,
            method: route.method,
            path: route.path,
            response_bytes: route.response_bytes,
        });
        let mut routes = device.chain(runtime).chain(slack);
        routes.find(|route| route.id == name)
    }
    fn deadline(self) -> Duration {
        match self.catalogue {
            Catalogue::Slack => SLACK_DEADLINE,
            _ => DEADLINE,
        }
    }
    fn takes(self, body: Option<&[u8]>) -> bool {
        match self.catalogue {
            Catalogue::Device => device_api::check_route_request_bytes(self.id, body),
            Catalogue::Runtime => hub_runtime::check_route_request_bytes(self.id, body),
            Catalogue::Slack => {
                body.is_some_and(|body| slack_connect::check_route_request_bytes(self.id, body))
            }
            Catalogue::Product { request_bytes } => match body {
                None => request_bytes == 0,
                Some(body) => body.len() <= request_bytes && is_object(body),
            },
        }
    }
    fn answers(self, body: &[u8]) -> bool {
        match self.catalogue {
            Catalogue::Device => device_api::check_route_response_bytes(self.id, body),
            Catalogue::Runtime => hub_runtime::check_route_response_bytes(self.id, body),
            Catalogue::Slack => slack_connect::check_route_response_bytes(self.id, body),
            Catalogue::Product { .. } => is_object(body),
        }
    }
}

/// An answer as it was received, before anything in it is checked.
struct Received {
    status: u16,
    body: Zeroizing<Vec<u8>>,
    sender: SendRequest<Full<Bytes>>,
    driver: Driver,
}

/// Sends `request` as the only one of its connection. A 200 may hold `limit` bytes, any other
/// answer only what a refusal needs.
async fn exchange(
    stream: TlsStream<TcpStream>,
    request: Request<Full<Bytes>>,
    deadline: Duration,
    limit: usize,
) -> Result<Received, ExchangeError> {
    let mut driver = Driver::idle();
    let result = tokio::time::timeout(deadline, async {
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
            limit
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
        Ok((status, Zeroizing::new(bytes.to_vec()), sender))
    })
    .await
    .unwrap_or(Err(ExchangeError::TimedOut));
    match result {
        Ok((status, body, sender)) => Ok(Received {
            status,
            body,
            sender,
            driver,
        }),
        Err(error) => {
            driver.close().await;
            Err(error)
        }
    }
}

/// A request that the device contract admits, ready to send once or again on a new connection.
#[derive(Clone)]
pub struct DeviceRequest {
    route: Route,
    target: String,
    /// The one item it is about, and where the answer names it.
    item: Option<(&'static str, String)>,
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
    /// `route` is a name in the device, hub-runtime or Slack catalogue. `id` fills the path's one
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
            target: id.map_or_else(
                || route.path.to_owned(),
                |id| route.path.replace(PARAMETER, id),
            ),
            item: id.map(|id| ("/id", id.to_owned())),
            body: body.map(|bytes| Zeroizing::new(bytes.to_vec())),
        })
    }
    /// `operation` is a name in [`PRODUCT_ROUTES`]. `id` is the record to read, change or list from,
    /// or the last one of the page before; `before` is where a further page starts. Each is refused
    /// where the route has no place for it.
    pub fn product(
        operation: &str,
        id: Option<&str>,
        before: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<Self, ExchangeError> {
        let product = PRODUCT_ROUTES
            .iter()
            .find(|route| route.id == operation)
            .ok_or(ExchangeError::InvalidRequest)?;
        let route = Route {
            catalogue: Catalogue::Product {
                request_bytes: product.request_bytes,
            },
            id: product.id,
            method: product.method,
            path: product.path,
            response_bytes: product.response_bytes,
        };
        let target = product
            .target(id, before)
            .filter(|_| route.takes(body))
            .ok_or(ExchangeError::InvalidRequest)?;
        Ok(Self {
            route,
            target,
            item: product.item.zip(id.map(str::to_owned)),
            body: body.map(|bytes| Zeroizing::new(bytes.to_vec())),
        })
    }
    pub fn route(&self) -> &'static str {
        self.route.id
    }

    /// Sends the request once and returns the answer only when it keeps the route's contract.
    pub async fn send(&self, connection: PinnedConnection) -> Result<DeviceAnswer, ExchangeError> {
        let (stream, authority) = connection.into_stream();
        let mut request = Request::builder()
            .method(self.route.method)
            .uri(self.target.as_str())
            .header("host", authority);
        let mut body = Bytes::new();
        if let Some(bytes) = &self.body {
            request = request.header("content-type", "application/json");
            body = Bytes::from_owner(bytes.clone());
        }
        let request = request
            .body(Full::new(body))
            .map_err(|_| ExchangeError::InvalidRequest)?;
        let Received {
            status,
            body,
            sender,
            mut driver,
        } = exchange(
            stream,
            request,
            self.route.deadline(),
            self.route.response_bytes,
        )
        .await?;
        let accepted = self.accept(status, &body);
        if accepted.is_ok() && self.route.id == HELD_ROUTE {
            return Ok(DeviceAnswer {
                body,
                connection: Some(HeldConnection {
                    _sender: sender,
                    driver,
                }),
            });
        }
        driver.close().await;
        accepted.map(|()| DeviceAnswer {
            body,
            connection: None,
        })
    }

    fn accept(&self, status: u16, body: &[u8]) -> Result<(), ExchangeError> {
        if status != 200 {
            return Err(DeviceRefusal::read(status, body)
                .map_or(ExchangeError::InvalidAnswer, ExchangeError::Refused));
        }
        // An answer about another item must not pass for the one that was asked about.
        let same_item = self.item.as_ref().is_none_or(|(place, id)| {
            jcs::parse_strict(body).is_ok_and(|value| {
                value
                    .pointer(place)
                    .is_some_and(|named| named == id.as_str())
            })
        });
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

/// One GET of a device path, for a route that the catalogues don't have. It is for native code
/// alone: a path that a page sent must never come here. A [`DeviceRequest`] takes a catalogue's
/// name instead of a path, so it can't become one.
#[derive(Clone)]
pub struct DeviceRead {
    path: String,
    limit: usize,
}
impl fmt::Debug for DeviceRead {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceRead")
            .field("limit", &self.limit)
            .finish_non_exhaustive()
    }
}
impl DeviceRead {
    /// `path` is below `/device/v1/` and made of letters, digits, `-`, `_` and single slashes, so
    /// it holds no query, escape or step upwards. An answer over `limit` bytes is refused, like
    /// any refusal over 1 KiB; `limit` itself is at most [`MAX_READ_BYTES`].
    pub fn new(path: &str, limit: usize) -> Result<Self, ExchangeError> {
        let plain = |part: &str| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        };
        let below = path
            .strip_prefix(DEVICE_API)
            .is_some_and(|rest| rest.split('/').all(plain));
        if !below || path.len() > MAX_READ_PATH || limit > MAX_READ_BYTES {
            return Err(ExchangeError::InvalidRequest);
        }
        Ok(Self {
            path: path.to_owned(),
            limit,
        })
    }

    /// Sends the request once. A refusal is an answer here, because the catalogue may lack its
    /// code. A redirect isn't one, and nothing follows it.
    pub async fn send(&self, connection: PinnedConnection) -> Result<RawAnswer, ExchangeError> {
        let (stream, authority) = connection.into_stream();
        let request = Request::get(self.path.as_str())
            .header("host", authority)
            .body(Full::default())
            .map_err(|_| ExchangeError::InvalidRequest)?;
        let mut received = exchange(stream, request, DEADLINE, self.limit).await?;
        received.driver.close().await;
        let Received { status, body, .. } = received;
        if !matches!(status, 200..=299 | 400..=599) || body.len() > self.limit {
            return Err(ExchangeError::InvalidAnswer);
        }
        Ok(RawAnswer { status, body })
    }
}

/// What the hub answered to a [`DeviceRead`]. Nothing in it is checked: its reader does that.
pub struct RawAnswer {
    pub status: u16,
    pub body: Zeroizing<Vec<u8>>,
}
impl fmt::Debug for RawAnswer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RawAnswer")
            .field("status", &self.status)
            .finish_non_exhaustive()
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
