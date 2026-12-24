//! AI credential review subjects: the pending record that `admin.v1` binds through its digest for
//! the ai group's two kinds. Each subject is checked member by member on the JSON value, so the
//! array and one-member map forms are refused, as TypeScript refuses them.
use super::{display_name, is_text, shape};
use crate::{snapshot::address, statements::common::id};
use serde_json::{Value, json};
use std::fmt;

const REDACTED: &str = "[redacted]";

fn account(value: &Value) -> bool {
    value["account"].is_null() || is_text(value, "account", address)
}

fn flow(value: &Value) -> Option<AiCredentialFlow> {
    match value["flow"].as_str()? {
        "hub" => Some(AiCredentialFlow::Hub),
        "transfer" => Some(AiCredentialFlow::Transfer),
        _ => None,
    }
}

pub(super) fn connect_subject(value: &Value) -> bool {
    shape(
        value,
        &["instance", "name", "flow", "enablePlan", "account"],
    ) && is_text(value, "instance", id)
        && is_text(value, "name", display_name)
        && flow(value).is_some()
        && value["enablePlan"].is_boolean()
        && account(value)
}

pub(super) fn disconnect_subject(value: &Value) -> bool {
    shape(value, &["instance", "name", "account"])
        && is_text(value, "instance", id)
        && is_text(value, "name", display_name)
        && account(value)
}

// Copies one checked member; the caller's value is read in place and never cloned.
fn owned(value: &Value, field: &str) -> String {
    value[field].as_str().unwrap_or_default().to_owned()
}

/// Where the sign-in runs: in a browser on the hub's machine, or on the desktop, which hands the
/// credential to the hub.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AiCredentialFlow {
    Hub,
    Transfer,
}
impl AiCredentialFlow {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hub => "hub",
            Self::Transfer => "transfer",
        }
    }
}

/// An `ai.credential-connect` subject. Debug leaves the account's address out.
#[derive(Clone, PartialEq, Eq)]
pub struct AiConnectSubject {
    pub instance: String,
    pub name: String,
    pub flow: AiCredentialFlow,
    pub enable_plan: bool,
    pub account: Option<String>,
}
impl AiConnectSubject {
    /// The subject, when the value passes the strict check.
    pub fn from_value(value: &Value) -> Option<Self> {
        if !connect_subject(value) {
            return None;
        }
        Some(Self {
            instance: owned(value, "instance"),
            name: owned(value, "name"),
            flow: flow(value)?,
            enable_plan: value["enablePlan"] == true,
            account: value["account"].as_str().map(str::to_owned),
        })
    }
    pub fn to_value(&self) -> Value {
        json!({
            "instance": self.instance,
            "name": self.name,
            "flow": self.flow.as_str(),
            "enablePlan": self.enable_plan,
            "account": self.account,
        })
    }
}
impl fmt::Debug for AiConnectSubject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiConnectSubject")
            .field("instance", &self.instance)
            .field("name", &self.name)
            .field("flow", &self.flow)
            .field("enable_plan", &self.enable_plan)
            .field("account", &self.account.as_ref().map(|_| REDACTED))
            .finish()
    }
}

/// An `ai.credential-disconnect` subject. Debug leaves the account's address out.
#[derive(Clone, PartialEq, Eq)]
pub struct AiDisconnectSubject {
    pub instance: String,
    pub name: String,
    pub account: Option<String>,
}
impl AiDisconnectSubject {
    /// The subject, when the value passes the strict check.
    pub fn from_value(value: &Value) -> Option<Self> {
        if !disconnect_subject(value) {
            return None;
        }
        Some(Self {
            instance: owned(value, "instance"),
            name: owned(value, "name"),
            account: value["account"].as_str().map(str::to_owned),
        })
    }
    pub fn to_value(&self) -> Value {
        json!({ "instance": self.instance, "name": self.name, "account": self.account })
    }
}
impl fmt::Debug for AiDisconnectSubject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiDisconnectSubject")
            .field("instance", &self.instance)
            .field("name", &self.name)
            .field("account", &self.account.as_ref().map(|_| REDACTED))
            .finish()
    }
}
