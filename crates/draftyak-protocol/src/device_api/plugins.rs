//! Switching one plugin off: the selection that the person saw, and the hub's answer.
use super::{admin::plugin_integer, is_text, shape};
use crate::statements::common::{MAX_SAFE, id};
use serde_json::Value;

/// The generation of a selection. Its ids and generation have the forms of a plugin review's
/// subject.
fn selection(value: &Value, min: u64, max: u64) -> Option<u64> {
    if !shape(value, &["registryId", "versionId", "registryGeneration"])
        || !is_text(value, "registryId", id)
        || !is_text(value, "versionId", id)
        || value["registryId"] == value["versionId"]
    {
        return None;
    }
    plugin_integer(&value["registryGeneration"], min, max)
}

/// The generation of the selection that the person saw.
pub(super) fn disable_request(value: &Value) -> Option<u64> {
    selection(value, 1, MAX_SAFE - 1)
}

/// The generation after the change: the asked one plus 1.
pub(super) fn disabled(value: &Value) -> Option<u64> {
    selection(value, 2, MAX_SAFE)
}

/// Whether `answer` says that exactly the selection that `request` names is off.
pub fn check_plugin_disabled(answer: &Value, request: &Value) -> bool {
    disable_request(request).is_some_and(|asked| disabled(answer) == Some(asked + 1))
        && answer["registryId"] == request["registryId"]
        && answer["versionId"] == request["versionId"]
}
