//! What the device calls of an account's connection flow share: the route table's form, byte caps
//! counted before parsing, and admission.
use crate::{
    jcs::{canonicalize, parse_strict},
    statements::{common::MAX_SAFE, decode, pair_confirm::DeviceCapability},
};
use serde::Serialize;
use serde_json::{Value, json};

pub(crate) const REDACTED: &str = "[redacted]";

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub id: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub role: &'static str,
    pub confirmation: &'static str,
    pub capability: &'static str,
    pub request: &'static str,
    pub request_bytes: usize,
    pub response_bytes: usize,
    pub response: &'static str,
}
// Connecting an account is an admin op, so every call needs a confirmed admin device.
pub(crate) const fn route(
    id: &'static str,
    path: &'static str,
    request: &'static str,
    request_bytes: usize,
    response: &'static str,
    response_bytes: usize,
) -> Route {
    Route {
        id,
        method: "POST",
        path,
        role: "device",
        confirmation: "confirmed",
        capability: "admin",
        request,
        request_bytes,
        response_bytes,
        response,
    }
}

pub(crate) fn shape(value: &Value, names: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|m| m.len() == names.len() && names.iter().all(|name| m.contains_key(*name)))
}
pub(crate) fn text<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value.get(field)?.as_str()
}
pub(crate) fn safe(value: &Value) -> bool {
    value.as_u64().is_some_and(|v| v <= MAX_SAFE)
}

fn side(r: &Route, way: &str) -> Option<(&'static str, usize)> {
    match way {
        "request" => Some((r.request, r.request_bytes)),
        "response" => Some((r.response, r.response_bytes)),
        _ => None,
    }
}

/// One contract's routes and its check of the schemas they name.
pub(crate) struct Contract {
    pub(crate) routes: &'static [Route],
    pub(crate) schema: fn(&str, &Value) -> bool,
}
impl Contract {
    pub(crate) fn catalogue(&self) -> Value {
        json!({ "routes": self.routes })
    }

    fn find(&self, name: &str) -> Option<&'static Route> {
        self.routes.iter().find(|r| r.id == name)
    }

    pub(crate) fn check_length(&self, name: &str, way: &str, byte_length: usize) -> bool {
        self.find(name)
            .and_then(|r| side(r, way))
            .is_some_and(|(_, cap)| byte_length <= cap)
    }

    // Received form: the raw byte length is checked before the bytes are parsed.
    pub(crate) fn receive(&self, name: &str, way: &str, bytes: &[u8]) -> Option<Value> {
        let (schema, cap) = self.find(name).and_then(|r| side(r, way))?;
        if bytes.len() > cap {
            return None;
        }
        let value = parse_strict(bytes).ok()?;
        (self.schema)(schema, &value).then_some(value)
    }

    // Value form: check the value's canonical JSON as received bytes.
    pub(crate) fn check_value(&self, name: &str, way: &str, value: &Value) -> bool {
        canonicalize(value).is_ok_and(|text| self.receive(name, way, text.as_bytes()).is_some())
    }

    /// The request's canonical JSON, if the route accepts it.
    pub(crate) fn request_body(&self, name: &str, value: &Value) -> Option<Vec<u8>> {
        let text = canonicalize(value).ok()?;
        self.receive(name, "request", text.as_bytes())?;
        Some(text.into_bytes())
    }

    /// A known, non-revoked device confirmed in the current epoch that holds the route's
    /// capability, given the device API's peer form.
    pub(crate) fn allows(&self, name: &str, peer: &Value) -> bool {
        let Some(r) = self.find(name) else {
            return false;
        };
        if !shape(
            peer,
            &[
                "role",
                "known",
                "revoked",
                "epoch",
                "confirmedEpoch",
                "capabilities",
                "sidecarClaim",
                "bootstrapDone",
            ],
        ) {
            return false;
        }
        let Some(held) = decode::<Vec<DeviceCapability>>(&peer["capabilities"]) else {
            return false;
        };
        peer["role"].is_string()
            && peer["known"].is_boolean()
            && peer["revoked"].is_boolean()
            && safe(&peer["epoch"])
            && (peer["confirmedEpoch"].is_null() || safe(&peer["confirmedEpoch"]))
            && peer["sidecarClaim"].is_boolean()
            && peer["bootstrapDone"].is_boolean()
            && held.iter().enumerate().all(|(i, c)| !held[..i].contains(c))
            && peer["known"] == true
            && peer["revoked"] == false
            && peer["role"] == r.role
            && peer["confirmedEpoch"] == peer["epoch"]
            && peer["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.contains(&json!(r.capability)))
    }
}
