//! The one secret a pending operation takes, and the `tool.secret-set` subject naming the AI
//! provider instance an API key is entered for. Errors and answers never repeat the secret.
use super::{admin::plugin_integer, display_name, endpoint::endpoint, is_text, shape, text};
use crate::{
    oauth_relay::visible,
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
        // Without TLS anyone on the way could read the key, on the owner's own network too.
        && text(value, "endpoint").starts_with("https:")
        && ["messages-api-v1", "responses-api-v1", "chat-completions-v1"]
            .contains(&text(value, "profile"))
}
