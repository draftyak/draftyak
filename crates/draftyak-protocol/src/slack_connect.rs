//! The Slack connection over L2: the one call that hands the two tokens of the owner's own Slack
//! app from the desktop's native window to the hub. The hub keeps the flow and checks the tokens
//! with Slack; these checks bind only the shapes, byte caps and admission both sides share.
pub use crate::flow_routes::Route;
use crate::{
    flow_routes::{Contract, REDACTED, route, shape, text},
    oauth_relay::visible,
    statements::common::id,
};
use serde_json::{Value, json};
use std::fmt;

pub const SLACK_CONNECT_ROUTES: &[Route] = &[route(
    "tokens",
    "/device/v1/accounts/slack/flow/tokens",
    "SlackFlowTokensRequest",
    8192,
    "SlackFlowView",
    8192,
)];

const CONTRACT: Contract = Contract {
    routes: SLACK_CONNECT_ROUTES,
    schema: check_schema,
};

pub fn catalogue() -> Value {
    CONTRACT.catalogue()
}

pub fn check_route_length(name: &str, way: &str, byte_length: usize) -> bool {
    CONTRACT.check_length(name, way, byte_length)
}

fn token(text: &str, prefix: &str) -> bool {
    text.strip_prefix(prefix)
        .is_some_and(|rest| visible(rest, 1024))
}

/// `xoxp-` and 1 to 1,024 visible ASCII characters.
pub fn check_user_token(text: &str) -> bool {
    token(text, "xoxp-")
}

/// `xapp-` and 1 to 1,024 visible ASCII characters.
pub fn check_app_token(text: &str) -> bool {
    token(text, "xapp-")
}

fn tokens_request(value: &Value) -> bool {
    shape(value, &["flowId", "userToken", "appToken"])
        && text(value, "flowId").is_some_and(id)
        && text(value, "userToken").is_some_and(check_user_token)
        && text(value, "appToken").is_some_and(check_app_token)
}

/// Strict wire shapes. The hub's flow view is checked only as a JSON object.
pub fn check_schema(name: &str, value: &Value) -> bool {
    match name {
        "SlackFlowTokensRequest" => tokens_request(value),
        "SlackFlowView" => value.is_object(),
        _ => false,
    }
}

pub fn check_route_request(name: &str, value: &Value) -> bool {
    CONTRACT.check_value(name, "request", value)
}
pub fn check_route_response(name: &str, value: &Value) -> bool {
    CONTRACT.check_value(name, "response", value)
}
pub fn check_route_request_bytes(name: &str, bytes: &[u8]) -> bool {
    CONTRACT.receive(name, "request", bytes).is_some()
}
pub fn check_route_response_bytes(name: &str, bytes: &[u8]) -> bool {
    CONTRACT.receive(name, "response", bytes).is_some()
}

/// A known, non-revoked device confirmed in the current epoch that holds the route's capability,
/// given the device API's peer form.
pub fn route_allows(name: &str, peer: &Value) -> bool {
    CONTRACT.allows(name, peer)
}

/// A refused request. It never carries a submitted value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("Slack connect request refused")]
pub struct SlackConnectRefused;

/// The `tokens` call. Rust sends it natively, so neither token ever enters the webview.
pub struct SlackFlowTokensRequest {
    flow_id: String,
    user_token: String,
    app_token: String,
}
impl SlackFlowTokensRequest {
    pub fn new(
        flow_id: &str,
        user_token: &str,
        app_token: &str,
    ) -> Result<Self, SlackConnectRefused> {
        if id(flow_id) && check_user_token(user_token) && check_app_token(app_token) {
            Ok(Self {
                flow_id: flow_id.into(),
                user_token: user_token.into(),
                app_token: app_token.into(),
            })
        } else {
            Err(SlackConnectRefused)
        }
    }
    /// The canonical JSON body.
    pub fn to_json(&self) -> Result<Vec<u8>, SlackConnectRefused> {
        CONTRACT
            .request_body(
                "tokens",
                &json!({
                    "flowId": self.flow_id,
                    "userToken": self.user_token,
                    "appToken": self.app_token,
                }),
            )
            .ok_or(SlackConnectRefused)
    }
}
impl fmt::Debug for SlackFlowTokensRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SlackFlowTokensRequest")
            .field("flow_id", &self.flow_id)
            .field("user_token", &REDACTED)
            .field("app_token", &REDACTED)
            .finish()
    }
}
