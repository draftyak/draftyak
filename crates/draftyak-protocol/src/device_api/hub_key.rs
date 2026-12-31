//! The change of the hub's identity key: its review subject, and the signed records that lead a
//! paired device from the key it has pinned to the one the hub has now.
use super::{admin::plugin_integer, is_text, shape, text};
use crate::{
    hash::sha256_hex,
    jcs::is_canonical,
    sign::base64url_decode,
    statements::{
        Statement,
        common::{MAX_SAFE, key, sha},
        hub_key_rotate::{HubKeyRotateStatement, KeyUse},
        open_typed_statement, parse_statement,
    },
};
use serde_json::Value;

/// The most often a hub ever changes its identity key, and so the longest chain of records.
pub const HUB_KEY_ROTATIONS_MAX: usize = 4_096;
/// The records of one answer, which so fits in 4 KiB.
pub const HUB_KEY_ROTATIONS_PER_ANSWER: usize = 4;
const TYP: &str = "hub-key-rotate.v1";

pub(super) fn key_rotate_subject(value: &Value) -> bool {
    shape(value, &["keyUse", "hub", "newHub", "epoch", "devices"])
        && value["keyUse"] == "identity"
        && is_text(value, "hub", sha)
        && is_text(value, "newHub", sha)
        && value["hub"] != value["newHub"]
        && plugin_integer(&value["epoch"], 0, MAX_SAFE).is_some()
        && plugin_integer(&value["devices"], 1, MAX_SAFE).is_some()
}

pub(super) fn rotations_request(value: &Value) -> bool {
    shape(value, &["hub"]) && is_text(value, "hub", sha)
}

fn rotation_statement(text: &str) -> bool {
    text.len() <= 512
        && base64url_decode(text)
            .is_some_and(|bytes| is_canonical(&bytes) && parse_statement(TYP, &bytes).is_some())
}

fn rotation(value: &Value) -> bool {
    shape(value, &["oldKey", "statement", "signature"])
        && is_text(value, "oldKey", key)
        && is_text(value, "statement", rotation_statement)
        && is_text(value, "signature", |text| {
            base64url_decode(text).is_some_and(|bytes| bytes.len() == 64)
        })
}

/// One answer. Others follow only a full one.
pub(super) fn rotations(value: &Value) -> bool {
    shape(value, &["rotations", "more"])
        && value["rotations"].as_array().is_some_and(|all| {
            all.len() <= HUB_KEY_ROTATIONS_PER_ANSWER
                && all.iter().all(rotation)
                && (value["more"] == false
                    || value["more"] == true && all.len() == HUB_KEY_ROTATIONS_PER_ANSWER)
        })
}

/// The change that `record` holds, signed by the key it names as the outgoing one, and that
/// key's hub ID.
fn opened(record: &Value) -> Option<(String, HubKeyRotateStatement)> {
    let old_key = base64url_decode(text(record, "oldKey"))?;
    let statement = open_typed_statement(
        TYP,
        &base64url_decode(text(record, "statement"))?,
        &base64url_decode(text(record, "signature"))?,
        &old_key,
    )?;
    match statement {
        Statement::Rotate(signed) => Some((sha256_hex(&old_key), signed)),
        _ => None,
    }
}

/// Whether `rotations`, all answers together, lead from the hub ID a device has pinned (`hub`)
/// to the key that the server proved in this handshake (`server`), each made in the `epoch` the
/// device was paired in. Only then may the device pin the server's key.
pub fn check_hub_key_chain(rotations: &[Value], context: &Value) -> bool {
    if !shape(context, &["hub", "epoch", "server"])
        || !is_text(context, "hub", sha)
        || !is_text(context, "server", sha)
        || !(1..=HUB_KEY_ROTATIONS_MAX).contains(&rotations.len())
    {
        return false;
    }
    let Some(epoch) = plugin_integer(&context["epoch"], 0, MAX_SAFE) else {
        return false;
    };
    let mut seen = vec![text(context, "hub").to_owned()];
    for record in rotations {
        let hub = &seen[seen.len() - 1];
        let Some((old, signed)) = rotation(record).then(|| opened(record)).flatten() else {
            return false;
        };
        let Some(new_key) = base64url_decode(&signed.new_key) else {
            return false;
        };
        let next = sha256_hex(&new_key);
        if old != *hub
            || signed.hub != *hub
            || signed.epoch != epoch
            || signed.key_use != KeyUse::Identity
            || seen.contains(&next)
        {
            return false;
        }
        seen.push(next);
    }
    context["server"] == seen[seen.len() - 1]
}
