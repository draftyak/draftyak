//! Switching one plugin off: the selection that the person saw, and the hub's answer. And the
//! package that the review of an install or upgrade stands for.
use super::{admin::plugin_integer, check_schema, is_text, shape, text};
use crate::{
    hash::{jcs_sha256, sha256_hex},
    jcs::{is_canonical, parse_strict},
    sign::base64url_decode,
    statements::common::{MAX_SAFE, id, sha},
};
use serde_json::Value;

/// The most bytes of a plugin's manifest as canonical JSON.
pub const PLUGIN_MANIFEST_MAX_BYTES: usize = 262_144;
/// The most bytes of a package's inventory as canonical JSON, more than its form can fill.
pub const PLUGIN_INVENTORY_MAX_BYTES: usize = 393_216;
/// The most files of a plugin's package.
pub const PLUGIN_FILES_MAX: usize = 1_024;
/// The most bytes of one of its files.
pub const PLUGIN_FILE_MAX_BYTES: u64 = 16_777_216;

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

fn document_text(text: &str, bytes: usize) -> bool {
    !text.is_empty() && text.len() <= (bytes * 4).div_ceil(3) && base64url_decode(text).is_some()
}

pub(super) fn package(value: &Value) -> bool {
    shape(value, &["id", "manifest", "inventory"])
        && is_text(value, "id", id)
        && is_text(value, "manifest", |text| {
            document_text(text, PLUGIN_MANIFEST_MAX_BYTES)
        })
        && is_text(value, "inventory", |text| {
            document_text(text, PLUGIN_INVENTORY_MAX_BYTES)
        })
}

/// Characters of `[a-z0-9._-]`, the first a letter or digit.
fn name_part(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && text
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
}

fn package_name(name: &str) -> bool {
    name.len() <= 214
        && match name.strip_prefix('@') {
            Some(scoped) => scoped
                .split_once('/')
                .is_some_and(|(scope, name)| name_part(scope) && name_part(name)),
            None => name_part(name),
        }
}

fn package_version(version: &str) -> bool {
    (1..=128).contains(&version.len())
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
}

/// The one base64 text of 64 bytes, as npm writes a SHA-512.
fn sha512(integrity: &str) -> bool {
    integrity
        .strip_prefix("sha512-")
        .and_then(|digest| digest.strip_suffix("=="))
        .is_some_and(|digest| {
            digest.len() == 86
                && digest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
                && digest.ends_with(['A', 'Q', 'g', 'w'])
        })
}

/// Relative, with `/` between the names, none of which is empty or starts with a dot.
fn package_path(path: &str) -> bool {
    path.len() <= 200
        && path.split('/').all(|name| {
            !name.is_empty()
                && !name.starts_with('.')
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_@.+-".contains(&b))
        })
}

fn package_file(value: &Value) -> bool {
    shape(value, &["path", "bytes", "sha256"])
        && is_text(value, "path", package_path)
        && value["bytes"]
            .as_u64()
            .is_some_and(|bytes| bytes <= PLUGIN_FILE_MAX_BYTES)
        && is_text(value, "sha256", sha)
}

/// The package and its files: the entry is one of them, and they stand in the order of their
/// paths, each once.
pub(super) fn inventory(value: &Value) -> bool {
    shape(value, &["name", "version", "integrity", "entry", "files"])
        && is_text(value, "name", package_name)
        && is_text(value, "version", package_version)
        && is_text(value, "integrity", sha512)
        && is_text(value, "entry", package_path)
        && value["files"].as_array().is_some_and(|files| {
            (1..=PLUGIN_FILES_MAX).contains(&files.len())
                && files.iter().all(package_file)
                && files.iter().any(|file| file["path"] == value["entry"])
                && files.is_sorted_by(|a, b| text(a, "path") < text(b, "path"))
        })
}

/// What the hashes in a plugin's review stand for.
#[derive(Debug, Clone, PartialEq)]
pub struct PluginPackage {
    /// The plugin's manifest exactly as its package declares it.
    pub manifest: Value,
    /// The package and its files: `{name,version,integrity,entry,files}`.
    pub inventory: Value,
}

/// The document that `text` holds, if it is canonical and has this hash.
fn opened(text: &str, sha256: &Value) -> Option<Value> {
    let bytes = base64url_decode(text)?;
    if *sha256 != sha256_hex(&bytes) || !is_canonical(&bytes) {
        return None;
    }
    parse_strict(&bytes).ok()
}

/// The package that the review of a plugin's install or upgrade stands for, if `answer` holds
/// exactly that. Only from this does a window show what the plugin may do. Whether the manifest
/// keeps its own contract isn't checked.
pub fn plugin_package(answer: &Value, review: &Value) -> Option<PluginPackage> {
    if !package(answer)
        || !check_schema("OperationReview", review)
        || !matches!(text(review, "kind"), "plugin.install" | "plugin.upgrade")
        || answer["id"] != review["id"]
    {
        return None;
    }
    let (plugin, to) = (&review["subject"]["pluginId"], &review["subject"]["to"]);
    let manifest = opened(text(answer, "manifest"), &to["manifestDigest"])?;
    let inventory = opened(text(answer, "inventory"), &to["inventoryDigest"])?;
    let send = match manifest.get("send") {
        Some(send) => to["sendDigest"] == jcs_sha256(send).ok()?,
        None => to["sendDigest"].is_null(),
    };
    (manifest["id"] == *plugin
        && manifest["version"] == to["version"]
        && manifest["egress"].is_object()
        && to["egressDigest"] == jcs_sha256(&manifest["egress"]).ok()?
        && send
        && self::inventory(&inventory)
        && inventory["version"] == to["version"])
        .then_some(PluginPackage {
            manifest,
            inventory,
        })
}

/// Whether [`plugin_package`] has something to show.
pub fn check_plugin_package(answer: &Value, review: &Value) -> bool {
    plugin_package(answer, review).is_some()
}
