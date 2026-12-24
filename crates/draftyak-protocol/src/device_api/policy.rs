//! The review subjects of the PIN change and of the two policy kinds that let one account's
//! content go to an AI provider, checked member by member as the other admin subjects are.
use super::{
    admin::{account_subject, plugin_integer},
    display_name,
    endpoint::endpoint,
    is_text, shape, text,
};
use crate::{
    jcs::bounded_value,
    statements::common::{MAX_SAFE, id},
};
use serde_json::{Map, Value, json};

pub(super) fn pin_change_subject(value: &Value) -> bool {
    shape(value, &["scope", "ownerUserId", "pinVersion"])
        && value["scope"] == "pin"
        && is_text(value, "ownerUserId", id)
        && plugin_integer(&value["pinVersion"], 1, MAX_SAFE - 1).is_some()
}

// `AI_HTTP_PROFILES`; the shared vectors hold every profile of the TypeScript list.
const PROFILES: [&str; 4] = [
    "messages-api-v1",
    "responses-api-v1",
    "chat-completions-v1",
    "responses-plan-v1",
];

const PROVIDER: [&str; 6] = [
    "instance",
    "providerName",
    "profile",
    "endpoint",
    "destination",
    "disclosureVersion",
];
// An account exactly as `account_subject` takes it, with one provider instance and the members
// that only `more` names beside it.
fn account_and_provider(value: &Value, more: &[&str], destinations: &[&str]) -> bool {
    let Ok(Value::Object(members)) = bounded_value(value) else {
        return false;
    };
    let (own, account): (Map<_, _>, Map<_, _>) = members
        .into_iter()
        .partition(|(name, _)| PROVIDER.contains(&&**name) || more.contains(&&**name));
    let destination = text(value, "destination");
    own.len() == PROVIDER.len() + more.len()
        && account_subject(&Value::Object(account))
        && is_text(value, "instance", id)
        // The request names two different ids, so its subject does too.
        && value["instance"] != value["account"]
        && is_text(value, "providerName", display_name)
        && PROFILES.contains(&text(value, "profile"))
        && is_text(value, "endpoint", endpoint)
        && destinations.contains(&destination)
        && plugin_integer(&value["disclosureVersion"], 1, MAX_SAFE).is_some()
        // Without TLS, content goes only to the owner's own machine or network.
        && (!destination.starts_with("cloud") || text(value, "endpoint").starts_with("https:"))
}

pub(super) fn routing_loosen_subject(value: &Value) -> bool {
    // One that isn't needed isn't listed, so each record has one form.
    let mut needed = Vec::new();
    if value["channel"] == "chat" || value["destination"] == "cloud-consumer-plan" {
        needed.push("training-off");
    }
    if value["channel"] == "chat" {
        needed.push("provider-named");
    }
    account_and_provider(
        value,
        &["training", "acknowledgements"],
        &[
            "local-network",
            "cloud-no-train",
            "cloud",
            "cloud-consumer-plan",
        ],
    ) && value["training"] == "no-train"
        // Any other destination would let a consumer plan pass without `training-off`.
        && (value["profile"] != "responses-plan-v1"
            || value["destination"] == "cloud-consumer-plan")
        && value["acknowledgements"] == json!(needed)
}

pub(super) fn auto_draft_enable_subject(value: &Value) -> bool {
    account_and_provider(value, &[], &["local", "cloud-no-train"])
        // Automatic drafting never uses a provider that the owner signs in to.
        && value["profile"] != "responses-plan-v1"
}
