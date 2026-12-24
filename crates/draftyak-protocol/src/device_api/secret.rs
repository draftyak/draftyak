//! The one secret a pending operation takes, and the `tool.secret-set` subject naming the AI
//! provider instance an API key is entered for. Errors and answers never repeat the secret.
use super::{addresses, admin::plugin_integer, display_name, is_text, shape, text};
use crate::{
    oauth_relay::{check_port, visible},
    statements::common::{MAX_SAFE, id},
};
use serde_json::Value;

pub(super) fn operation_secret(value: &Value) -> bool {
    shape(value, &["secret"]) && is_text(value, "secret", |secret| visible(secret, 8192))
}

pub(super) fn operation_secret_held(value: &Value) -> bool {
    shape(value, &["id"]) && is_text(value, "id", id)
}

// The manifest's form of a plugin id.
fn plugin_id(text: &str) -> bool {
    let alphanumeric = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let name = |part: &str| {
        part.bytes().next().is_some_and(alphanumeric)
            && part.bytes().all(|b| alphanumeric(b) || b"._-".contains(&b))
    };
    text.len() <= 64
        && match text.strip_prefix('@') {
            Some(scoped) => scoped
                .split_once('/')
                .is_some_and(|(scope, plugin)| name(scope) && name(plugin)),
            None => name(text),
        }
}

// A scheme, host, optional port and path. User information, a query and a fragment, which could
// each carry a key, have no place in the form, and nor does an escape.
fn endpoint(text: &str) -> bool {
    let Some((scheme, rest)) = text.split_once("://") else {
        return false;
    };
    let standard = match scheme {
        "http" => "80",
        "https" => "443",
        _ => return false,
    };
    let Some(slash) = rest.find('/') else {
        return false;
    };
    let (authority, path) = rest.split_at(slash);
    // A malformed port stays with the name, which then fits no host form.
    let (name, port) = match authority.rsplit_once(':') {
        Some((name, port)) if check_port(port) => (name, port),
        _ => (authority, ""),
    };
    text.len() <= 2048
        && port != standard
        && addresses::host(name)
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@/".contains(&b))
        && !path
            .split('/')
            .any(|segment| segment == "." || segment == "..")
}

pub(super) fn secret_set_subject(value: &Value) -> bool {
    shape(
        value,
        &[
            "v",
            "intent",
            "instanceId",
            "configurationRevision",
            "pluginId",
            "providerName",
            "endpoint",
            "profile",
        ],
    ) && plugin_integer(&value["v"], 1, 1).is_some()
        && ["set", "replace"].contains(&text(value, "intent"))
        && is_text(value, "instanceId", id)
        && plugin_integer(&value["configurationRevision"], 1, MAX_SAFE).is_some()
        && is_text(value, "pluginId", plugin_id)
        && is_text(value, "providerName", display_name)
        && is_text(value, "endpoint", endpoint)
        && ["messages-api-v1", "responses-api-v1", "chat-completions-v1"]
            .contains(&text(value, "profile"))
}
