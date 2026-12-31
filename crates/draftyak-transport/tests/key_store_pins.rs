use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

const MANIFEST: &str = include_str!("../Cargo.toml");
const PROTOCOL_MANIFEST: &str = include_str!("../../draftyak-protocol/Cargo.toml");
const DESKTOP_MANIFEST: &str = include_str!("../../draftyak-desktop-pairing/Cargo.toml");
const PROFILE_MANIFEST: &str = include_str!("../../draftyak-native-profile-resource/Cargo.toml");
const CAPSULE_MANIFEST: &str = include_str!("../../draftyak-recovery-capsule/Cargo.toml");
const PLATFORM_MANIFEST: &str = include_str!("../../draftyak-sidecar-platform/Cargo.toml");
const APP_MANIFEST: &str = include_str!("../../../apps/app/src-tauri/Cargo.toml");
const WORKSPACE: &str = include_str!("../../Cargo.toml");
const LOCK: &str = include_str!("../../Cargo.lock");
const POLICY: &str = include_str!("../../deny.toml");
const LIB: &str = include_str!("../src/lib.rs");
const STORE: &str = include_str!("../src/key_store/mod.rs");
const CLIPPY: &str = include_str!("../clippy.toml");
const CLIPPY_POLICY: &str = r#"disallowed-types = [
    { path = "keyring_core::mock::Store", reason = "Native identity storage must not use the upstream in-memory mock store." },
    { path = "keyring_core::mock::Cred", reason = "Native identity storage must not use the upstream in-memory mock store." },
    { path = "keyring_core::mock::CredData", reason = "Native identity storage must not use the upstream in-memory mock store." },
]
disallowed-methods = [
    { path = "keyring_core::mock::Store::new", reason = "Native identity storage must not use the upstream in-memory mock store." },
    { path = "keyring_core::Entry::new", reason = "Entries come only from the platform store, never from the process-wide default store." },
    { path = "keyring_core::Entry::new_with_modifiers", reason = "Entries come only from the platform store, never from the process-wide default store." },
    { path = "keyring_core::Entry::search", reason = "Entries come only from the platform store, never from the process-wide default store." },
    { path = "keyring_core::set_default_store", reason = "Entries come only from the platform store, never from the process-wide default store." },
    { path = "keyring_core::get_default_store", reason = "Entries come only from the platform store, never from the process-wide default store." },
    { path = "keyring_core::unset_default_store", reason = "Entries come only from the platform store, never from the process-wide default store." },
]"#;
const P256: &str =
    "p256 = { version = \"=0.14.0\", default-features = false, features = [\"ecdsa\", \"pkcs8\"] }";
const P256_IMPORT: &str = "use p256::{ecdsa::SigningKey, pkcs8::DecodePrivateKey};";
const UNIX_TARGET: &str = "[target.'cfg(all(unix, not(any(target_os = \"macos\", target_os = \"ios\", target_os = \"android\"))))'.dependencies]";
const UNIX_STORE: &str = "zbus-secret-service-keyring-store = { version = \"=2.0.0\", optional = true, features = [\"crypto-rust\"] }";
const NATIVE_STORE_FEATURE: &str = "native-store = [\"dep:keyring-core\", \"dep:windows-native-keyring-store\", \"dep:apple-native-keyring-store\", \"dep:zbus-secret-service-keyring-store\"]";
const FEATURES: [&str; 3] = ["default = []", NATIVE_STORE_FEATURE, "mock-store = []"];
const MACOS_TARGET: &str = "[target.'cfg(target_os = \"macos\")'.dependencies]";
const STORE_ROWS: [(&str, &str); 4] = [
    (
        "[dependencies]",
        "keyring-core = { version = \"=1.0.1\", optional = true }",
    ),
    (
        "[target.'cfg(target_os = \"windows\")'.dependencies]",
        "windows-native-keyring-store = { version = \"=1.1.0\", optional = true }",
    ),
    (
        MACOS_TARGET,
        "apple-native-keyring-store = { version = \"=1.0.2\", optional = true, features = [\"keychain\"] }",
    ),
    (UNIX_TARGET, UNIX_STORE),
];
const MEMBERS: &str = "members = [\"draftyak-protocol\", \"draftyak-transport\", \"draftyak-desktop-pairing\", \"draftyak-native-profile-resource\", \"draftyak-recovery-capsule\", \"draftyak-sidecar-platform\", \"../apps/app/src-tauri\"]";
const APP: &str = "draftyak-desktop";
const PROFILE: &str = "draftyak-native-profile-resource";
const CAPSULE: &str = "draftyak-recovery-capsule";
const PLATFORM: &str = "draftyak-sidecar-platform";
const SOURCE_FILES: [&str; 25] = [
    "device_events.rs",
    "device_request.rs",
    "key_store/forget_tests.rs",
    "key_store/hub_rotation.rs",
    "key_store/linux_environment.rs",
    "key_store/master_key.rs",
    "key_store/master_key/tests.rs",
    "key_store/mod.rs",
    "key_store/paired.rs",
    "key_store/paired/tests.rs",
    "key_store/platform.rs",
    "key_store/platform_controls.rs",
    "key_store/profile_scope.rs",
    "key_store/profile_scope/tests.rs",
    "key_store/recovery_code.rs",
    "key_store/recovery_code/tests.rs",
    "key_store/testing.rs",
    "lib.rs",
    "pairing.rs",
    "payload.rs",
    "sas.rs",
    "sidecar.rs",
    "statements.rs",
    "tls.rs",
    "websocket.rs",
];
const LINT_ESCAPES: [&str; 3] = ["clippy::all", "clippy::style", "warnings"];
const DEFAULT_STORE_CALLS: [&str; 5] = [
    "Entry::new",
    "Entry::new_with_modifiers",
    "Entry::search",
    "set_default_store",
    "get_default_store",
];
const SIGNING_CALLS: [&str; 9] = [
    "Signer",
    "hazmat",
    "sign_prehash",
    "sign_digest",
    "recoverable",
    "try_sign",
    "sign_with_rng",
    "multipart_sign",
    "as_nonzero_scalar",
];
// A saved key is looked up by the service and account it was saved under. On Linux a `target`
// modifier would become part of that lookup and hide every key saved without it.
const PLATFORM_OPEN: &str = r#"
pub(super) fn open(service: &str, account: &str) -> Result<Arc<dyn RecordStore>, StoreError> {
    let modifiers = if cfg!(target_os = "windows") {
        HashMap::from([("persistence", "Local")])
    } else {
        HashMap::new()
    };
    let entry = store()?
        .build(service, account, Some(&modifiers))
"#;
const REGISTRY: &str = "registry+https://github.com/rust-lang/crates.io-index";
const UNIX_STORE_CRATE: &str = "zbus-secret-service-keyring-store";
// The Secret Service and D-Bus crates behind the Unix store, each with every crate that may depend
// on it. A new route to one of them adds a dependent to a row here or to draftyak-transport. A crate
// that is locked twice has a row for each version.
const STORE_GRAPH: [(&str, &str, &[&str]); 9] = [
    (
        "secret-service",
        "6.0.0",
        &["zbus-secret-service-keyring-store"],
    ),
    (
        "zbus",
        "6.10.0",
        &["secret-service", "zbus-secret-service-keyring-store"],
    ),
    (
        "zbus-secret-service-keyring-store",
        "2.0.0",
        &["draftyak-transport"],
    ),
    ("zbus_macros", "6.10.0", &["zbus"]),
    ("zbus_utils", "6.2.1", &["zbus", "zbus_macros"]),
    ("zcheapstr", "1.4.0", &["zbus"]),
    ("zocket", "0.2.1", &["zbus", "zruntime"]),
    ("zruntime", "0.2.5", &["secret-service"]),
    ("zruntime", "0.3.0", &["zbus"]),
];
// The other crates that only the Unix store brings to the transport, for any target. A new one is
// refused until it is listed here, even when the desktop app already has it.
const STORE_ONLY: [&str; 33] = [
    "aes",
    "async-trait",
    "block-padding",
    "bumpalo",
    "cbc",
    "cipher",
    "endi",
    "errno",
    "fastrand",
    "futures-io",
    "hex",
    "inout",
    "js-sys",
    "linux-raw-sys",
    "memoffset",
    "num",
    "num-complex",
    "num-iter",
    "num-rational",
    "ordered-stream",
    "rustix",
    "rustversion",
    "serde_repr",
    "tempfile",
    "tracing",
    "tracing-core",
    "uds_windows",
    "uuid",
    "wasm-bindgen",
    "wasm-bindgen-macro",
    "wasm-bindgen-macro-support",
    "wasm-bindgen-shared",
    "winnow",
];
// Further versions of crates that others need too. zbus and zruntime ask for them on Windows, where
// nothing uses either, so no target builds them.
const STORE_ONLY_VERSIONS: [(&str, &str); 2] =
    [("windows-link", "0.101.0"), ("windows-sys", "0.101.0")];
const ADVISORIES: [&str; 4] = [
    "unmaintained = \"all\"",
    "unsound = \"all\"",
    "yanked = \"deny\"",
    "ignore = [",
];
// The advisories deny.toml accepts, each for one exact crate that only the desktop app needs.
const ACCEPTED: [(&str, &str, &str); 2] = [
    ("RUSTSEC-2024-0429", "glib", "0.18.5"),
    ("RUSTSEC-2024-0370", "proc-macro-error", "1.0.4"),
];
const SOURCES: [&str; 4] = [
    "unknown-registry = \"deny\"",
    "unknown-git = \"deny\"",
    "allow-registry = [\"https://github.com/rust-lang/crates.io-index\"]",
    "allow-git = []",
];

const UNLISTED_SOURCE: &str =
    "the source files changed; check a new file against these rules, then list it";
const LINT_ESCAPE: &str = "a source turns off a clippy group, the clippy bans or all warnings";
const UPSTREAM_MOCK: &str = "a source names or glob-imports the upstream keyring_core mock module";
const DEFAULT_STORE: &str = "a source uses the process-wide default credential store";
const P256_USE: &str =
    "p256 is imported once, in key_store/mod.rs, as SigningKey and DecodePrivateKey";
const SIGNING_CALL: &str = "a source signs directly instead of through the protocol crate";
const RECORD_LOOKUP: &str =
    "key_store/platform.rs must look a key up by its service and account alone";
const OUTSIDE_SRC: &str = "a module path or include leaves src/";

const UNRESOLVED: &str = "Cargo.lock is unreadable or has an unresolvable dependency";
const MEMBERS_CHANGED: &str = "the workspace members changed";
const LEFT_LOCK: &str = "a recorded crate left the lock but its row remains";
const UNRECORDED: &str = "the Unix store brings in a new crate; check it, then list it";
const VERSION_OR_SOURCE: &str = "a recorded crate's version or source changed";
const ROUTES: &str = "a route to a recorded crate changed";
const GRAPH: &str = "deny.toml must audit all features on every target";
const ADVISORY_POLICY: &str =
    "deny.toml advisories must stay strict, with exactly the recorded exceptions";
const SOURCES_CHANGED: &str = "deny.toml sources changed";
const STORE_SCOPE: &str = "a store row or feature left its approved section";

fn manifest_lines(manifest: &str) -> Vec<(&str, &str)> {
    let mut section = "";
    manifest
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| {
            if line.starts_with('[') {
                section = line;
            }
            (section, line)
        })
        .collect()
}
/// [features] holds exactly the approved lines, and every line naming a keyring crate is an
/// approved store row in its exact section or the native-store feature itself.
fn store_manifest_scope(manifest: &str) -> bool {
    let lines = manifest_lines(manifest);
    let features: Vec<_> = lines
        .iter()
        .filter(|(section, line)| *section == "[features]" && *line != "[features]")
        .map(|(_, line)| *line)
        .collect();
    let mut stores: Vec<_> = lines
        .into_iter()
        .filter(|(_, line)| line.contains("keyring"))
        .collect();
    stores.sort_unstable();
    let mut approved = STORE_ROWS.to_vec();
    approved.push(("[features]", NATIVE_STORE_FEATURE));
    approved.sort_unstable();
    features == FEATURES && stores == approved
}
fn signing_pin(manifest: &str) -> bool {
    manifest
        .lines()
        .filter(|line| line.trim().starts_with("p256 ="))
        .collect::<Vec<_>>()
        == [P256]
}
fn configures_lints(manifest: &str) -> bool {
    manifest
        .lines()
        .map(str::trim_start)
        .any(|line| line.starts_with("[lints") || line.starts_with("lints"))
}
fn enables_mock_store_outside_dev_dependencies(manifest: &str) -> bool {
    let mut section = "";
    manifest.lines().map(str::trim).any(|line| {
        if line.starts_with('[') {
            section = line;
            return false;
        }
        line.contains("mock-store")
            && !section.ends_with("dev-dependencies]")
            && !(section == "[features]" && line == "mock-store = []")
    })
}

fn workspace_mock_store_scope(workspace: &str, manifests: [&str; 7]) -> bool {
    workspace
        .lines()
        .filter(|line| line.trim_start().starts_with("members"))
        .eq([MEMBERS])
        && manifests
            .into_iter()
            .all(|manifest| !enables_mock_store_outside_dev_dependencies(manifest))
}

fn source_files() -> Vec<(String, String)> {
    fn walk(dir: &Path, root: &Path, files: &mut Vec<(String, String)>) {
        for entry in fs::read_dir(dir).expect("src/ is readable") {
            let path = entry.expect("src/ is readable").path();
            if path.is_dir() {
                walk(&path, root, files);
            } else {
                let name = path.strip_prefix(root).unwrap().to_string_lossy();
                let text = fs::read_to_string(&path).expect("every source is UTF-8 text");
                files.push((name.replace('\\', "/"), text));
            }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    walk(&root, &root, &mut files);
    files.sort();
    files
}
fn compact(source: &str) -> String {
    source.split_whitespace().collect()
}
fn mentions(text: &str, token: &str) -> bool {
    text.match_indices(token).any(|(start, _)| {
        !text
            .as_bytes()
            .get(start + token.len())
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
    })
}
fn names_upstream_mock(source: &str) -> bool {
    let text = compact(source);
    let bytes = text.as_bytes();
    text.contains("keyring_core::*")
        || text.match_indices("keyring_core::{").any(|(start, _)| {
            text[start..]
                .split(';')
                .next()
                .is_some_and(|group| group.contains('*'))
        })
        || text.match_indices("mock").any(|(start, _)| {
            matches!(
                start.checked_sub(1).map(|before| bytes[before]),
                Some(b':' | b',' | b'{')
            ) || matches!(
                bytes.get(start + "mock".len()),
                Some(b':' | b',' | b'}' | b';' | b')' | b']')
            )
        })
}
fn leaves_src(text: &str) -> bool {
    text.contains("include!(")
        || ["[path=", ",path="].iter().any(|attribute| {
            text.match_indices(attribute).any(|(start, _)| {
                !text[start + attribute.len()..]
                    .strip_prefix('"')
                    .and_then(|rest| rest.split_once('"'))
                    .is_some_and(|(file, _)| !file.contains("..") && !file.contains(['/', '\\']))
            })
        })
}

/// Every problem is fixed text; an empty list means every source keeps the store and signing rules.
fn source_problems(files: &[(String, String)]) -> Vec<&'static str> {
    let mut problems = Vec::new();
    let mut require = |ok: bool, problem: &'static str| {
        if !ok && !problems.contains(&problem) {
            problems.push(problem);
        }
    };
    require(
        files.iter().map(|(name, _)| name.as_str()).eq(SOURCE_FILES),
        UNLISTED_SOURCE,
    );
    let mut imports = 0;
    for (name, source) in files {
        let text = compact(source);
        require(
            !text.contains("clippy::disallowed")
                && !LINT_ESCAPES.iter().any(|token| mentions(&text, token)),
            LINT_ESCAPE,
        );
        require(!names_upstream_mock(source), UPSTREAM_MOCK);
        require(
            !DEFAULT_STORE_CALLS.iter().any(|call| mentions(&text, call)),
            DEFAULT_STORE,
        );
        for line in source.lines().filter(|line| line.contains("p256")) {
            imports += 1;
            require(name == "key_store/mod.rs" && line == P256_IMPORT, P256_USE);
        }
        require(
            !SIGNING_CALLS.iter().any(|call| text.contains(call)),
            SIGNING_CALL,
        );
        require(
            name != "key_store/platform.rs" || text.contains(&compact(PLATFORM_OPEN)),
            RECORD_LOOKUP,
        );
        require(!leaves_src(&text), OUTSIDE_SRC);
    }
    require(imports == 1, P256_USE);
    problems
}

#[test]
fn clippy_bans_the_upstream_mock_and_default_store_and_no_source_turns_the_bans_off() {
    assert_eq!(CLIPPY.trim(), CLIPPY_POLICY, "the clippy bans changed");
    for invalid in [
        CLIPPY.replace("keyring_core::mock::Store\"", "keyring_core::Entry\""),
        CLIPPY.replace("disallowed-types", "allowed-types"),
        CLIPPY.replacen("    { path = \"keyring_core::Entry::new\",", "    #", 1),
        format!("{CLIPPY}\nallow-invalid = true\n"),
    ] {
        assert_ne!(invalid.trim(), CLIPPY_POLICY);
    }
    assert!(
        !configures_lints(MANIFEST),
        "the transport manifest must not set lint levels"
    );
    for invalid in [
        format!("{MANIFEST}\n[lints.clippy]\ndisallowed_types = \"allow\"\n"),
        format!("{MANIFEST}\n[lints]\nworkspace = true\n"),
        format!("lints.clippy.style = \"allow\"\n{MANIFEST}"),
    ] {
        assert!(configures_lints(&invalid));
    }
    assert!(
        !Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(".clippy.toml")
            .exists(),
        "a second clippy configuration would replace the bans"
    );
    let problems = source_problems(&source_files());
    assert!(problems.is_empty(), "transport sources: {problems:?}");
}
#[test]
fn source_rules_refuse_mock_paths_lint_escapes_default_stores_and_new_signing() {
    let files = source_files();
    assert!(source_problems(&files).is_empty());
    let edit = |name: &str, old: &str, new: &str| {
        let mut edited = files.clone();
        let (_, source) = edited
            .iter_mut()
            .find(|(file, _)| file == name)
            .expect("listed source");
        assert!(
            source.contains(old),
            "{name} no longer holds the edited text"
        );
        *source = source.replacen(old, new, 1);
        source_problems(&edited)
    };
    let mut added = files.clone();
    added.push((
        "key_store/volatile.rs".to_owned(),
        "pub(super) fn volatile() -> keyring_core::Entry {\n    keyring_core::Entry::new_with_credential(std::sync::Arc::new(keyring_core::mock::Cred {\n        specifiers: (String::new(), String::new()),\n        inner: Default::default(),\n    }))\n}\n".to_owned(),
    ));
    added.sort();
    assert_eq!(source_problems(&added), [UNLISTED_SOURCE, UPSTREAM_MOCK]);
    let mut partial = files.clone();
    partial.retain(|(name, _)| !name.starts_with("key_store/"));
    assert!(source_problems(&partial).contains(&UNLISTED_SOURCE));
    let grouped = "use keyring_core::{CredentialStore, Entry};";
    let platform = "key_store/platform.rs";
    for (name, old, new, problems) in [
        (
            platform,
            grouped,
            "use keyring_core::{CredentialStore, Entry, mock};",
            &[UPSTREAM_MOCK][..],
        ),
        (
            platform,
            grouped,
            "use keyring_core::{CredentialStore, Entry, mock as fallback};",
            &[UPSTREAM_MOCK],
        ),
        (
            platform,
            grouped,
            "use keyring_core::{CredentialStore, Entry,\n    mock\n    as  fallback};",
            &[UPSTREAM_MOCK],
        ),
        (
            platform,
            grouped,
            "use keyring_core::{\n    CredentialStore, Entry,\n    mock::{Cred, CredData},\n};",
            &[UPSTREAM_MOCK],
        ),
        (platform, grouped, "use keyring_core::*;", &[UPSTREAM_MOCK]),
        (
            platform,
            grouped,
            "use keyring_core::{CredentialStore, Entry, *};",
            &[UPSTREAM_MOCK],
        ),
        ("tls.rs", "", "#![allow(clippy::style)]\n", &[LINT_ESCAPE]),
        (
            "websocket.rs",
            "",
            "#![allow(clippy::all)]\n",
            &[LINT_ESCAPE],
        ),
        (
            "payload.rs",
            "",
            "#![expect(clippy::disallowed_types)]\n",
            &[LINT_ESCAPE],
        ),
        (
            "sidecar.rs",
            "",
            "#![cfg_attr(test, allow(clippy :: disallowed_methods))]\n",
            &[LINT_ESCAPE],
        ),
        (
            "key_store/linux_environment.rs",
            "",
            "#![allow(\n    clippy::style\n)]\n",
            &[LINT_ESCAPE],
        ),
        (
            "key_store/testing.rs",
            "",
            "#![allow(unused, warnings)]\n",
            &[LINT_ESCAPE],
        ),
        (
            "key_store/testing.rs",
            "",
            "#![allow(renamed_and_removed_lints, clippy::disallowed_type)]\n",
            &[LINT_ESCAPE],
        ),
        (
            platform,
            "",
            "fn fallback() -> keyring_core::Result<Entry> {\n    Entry::new(\"s\", \"u\")\n}\n",
            &[DEFAULT_STORE],
        ),
        (
            "lib.rs",
            "",
            "fn fallback() {\n    let _ = keyring_core::get_default_store();\n}\n",
            &[DEFAULT_STORE],
        ),
        (
            "key_store/platform_controls.rs",
            "",
            "fn fallback() {\n    keyring_core::unset_default_store();\n}\n",
            &[DEFAULT_STORE],
        ),
        (
            "key_store/mod.rs",
            P256_IMPORT,
            "use p256::{\n    ecdsa::{SigningKey, signature::Signer},\n    pkcs8::DecodePrivateKey,\n};",
            &[P256_USE, SIGNING_CALL],
        ),
        ("tls.rs", "", "use p256::ecdsa::SigningKey;\n", &[P256_USE]),
        (
            "key_store/mod.rs",
            "        &self.signing\n",
            "        let _ = self.signing.sign_recoverable(b\"DYTEST\");\n        &self.signing\n",
            &[SIGNING_CALL],
        ),
        (
            platform,
            "HashMap::new()",
            "HashMap::from([(\"target\", \"DYTEST\")])",
            &[RECORD_LOOKUP],
        ),
        (
            platform,
            ".build(service, account,",
            ".build(service, &account.to_uppercase(),",
            &[RECORD_LOOKUP],
        ),
        (
            platform,
            "#[path = \"platform_controls.rs\"]",
            "#[path = \"../../tests/support/controls.rs\"]",
            &[OUTSIDE_SRC],
        ),
        (
            "lib.rs",
            "",
            "include!(\"../tests/support/extra.rs\");\n",
            &[OUTSIDE_SRC],
        ),
    ] {
        assert_eq!(edit(name, old, new), problems, "{new}");
    }
}
#[test]
fn signing_storage_reuses_the_exact_protocol_p256_generation_and_features() {
    assert!(signing_pin(MANIFEST));
    for invalid in [
        MANIFEST.replace("=0.14.0", "0.14.0"),
        MANIFEST.replace("=0.14.0", "=0.14.1"),
        MANIFEST.replace(
            P256,
            &P256.replace("default-features = false", "default-features = true"),
        ),
        MANIFEST.replace(P256, &P256.replace("\"pkcs8\"", "\"pem\"")),
    ] {
        assert!(!signing_pin(&invalid));
    }
}
#[test]
fn stores_have_only_the_approved_exact_target_rows_and_features() {
    assert!(store_manifest_scope(MANIFEST));
    let (_, keyring) = STORE_ROWS[0];
    let (_, windows) = STORE_ROWS[1];
    let (_, apple) = STORE_ROWS[2];
    for invalid in [
        MANIFEST.replace(
            MACOS_TARGET,
            "[target.'cfg(any(target_os = \"macos\", target_os = \"ios\"))'.dependencies]",
        ),
        MANIFEST.replace(
            "mock-store = []",
            "mock-store = []\nextra = [\"zbus-secret-service-keyring-store/rt-tokio\"]",
        ),
        MANIFEST.replace("mock-store = []", "mock-store = []\nquiet = []"),
        MANIFEST.replace("default = []", "default = [\"native-store\"]"),
        MANIFEST.replace(
            NATIVE_STORE_FEATURE,
            &NATIVE_STORE_FEATURE.replace(
                "\"dep:keyring-core\"",
                "\"dep:keyring-core\", \"dep:android-native-keyring-store\"",
            ),
        ),
        MANIFEST
            .replace(&format!("{keyring}\n"), "")
            .replace(windows, &format!("{windows}\n{keyring}")),
        MANIFEST.replace(
            "[dev-dependencies]\n",
            &format!("[dev-dependencies]\n{keyring}\n"),
        ),
        MANIFEST.replace(
            apple,
            &apple.replace("\"keychain\"", "\"keychain\", \"protected\""),
        ),
        format!(
            "{MANIFEST}\n[target.'cfg(target_os = \"android\")'.dependencies]\nandroid-native-keyring-store = {{ version = \"=1.0.0\", optional = true }}\n"
        ),
        format!(
            "{MANIFEST}\n[target.'cfg(target_os = \"ios\")'.dependencies]\napple-native-keyring-store = {{ version = \"=1.0.2\", optional = true, features = [\"protected\"] }}\n"
        ),
        format!(
            "{MANIFEST}\n[target.'cfg(target_os = \"linux\")'.dependencies]\ndbus-secret-service-keyring-store = {{ version = \"=1.0.0\", optional = true }}\n"
        ),
        MANIFEST.replace(
            UNIX_TARGET,
            "[target.'cfg(target_os = \"linux\")'.dependencies]",
        ),
        MANIFEST.replace(
            UNIX_STORE,
            &UNIX_STORE.replace(", features = [\"crypto-rust\"]", ""),
        ),
        MANIFEST.replace(
            UNIX_STORE,
            &UNIX_STORE.replace("crypto-rust", "crypto-openssl"),
        ),
        format!("{MANIFEST}\n{UNIX_TARGET}\n{UNIX_STORE}\n"),
    ] {
        assert_ne!(invalid, MANIFEST);
        assert!(
            !store_manifest_scope(&invalid),
            "store manifest scope widened"
        );
    }
}
#[test]
fn the_explicit_mock_module_is_gated_and_never_a_product_store_fallback() {
    assert!(LIB.contains("pub mod key_store;"));
    assert!(STORE.contains("#[cfg(any(test, feature = \"mock-store\"))]\npub mod testing;"));
    assert!(!STORE.contains("testing::TestStore"));
}
#[test]
fn no_workspace_member_enables_the_mock_store_outside_dev_dependencies() {
    assert!(workspace_mock_store_scope(
        WORKSPACE,
        [
            MANIFEST,
            PROTOCOL_MANIFEST,
            DESKTOP_MANIFEST,
            PROFILE_MANIFEST,
            CAPSULE_MANIFEST,
            PLATFORM_MANIFEST,
            APP_MANIFEST
        ]
    ));
    let consumer =
        "draftyak-transport = { path = \"../draftyak-transport\", features = [\"mock-store\"] }";
    for invalid in [
        MANIFEST.replace("default = []", "default = [\"mock-store\"]"),
        MANIFEST.replace(
            NATIVE_STORE_FEATURE,
            &NATIVE_STORE_FEATURE.replace("\"]", "\", \"mock-store\"]"),
        ),
        PROTOCOL_MANIFEST.replace(
            "[dev-dependencies]",
            &format!("{consumer}\n\n[dev-dependencies]"),
        ),
        format!("{PROTOCOL_MANIFEST}\n[target.'cfg(unix)'.dependencies]\n{consumer}\n"),
        format!(
            "{PROTOCOL_MANIFEST}\n[features]\ntest-store = [\"draftyak-transport/mock-store\"]\n"
        ),
    ] {
        assert!(enables_mock_store_outside_dev_dependencies(&invalid));
    }
    assert!(!enables_mock_store_outside_dev_dependencies(&format!(
        "{PROTOCOL_MANIFEST}\n[target.'cfg(unix)'.dev-dependencies]\n{consumer}\n"
    )));
}

#[test]
fn desktop_member_mock_checks_cover_regular_target_and_feature_dependencies() {
    let manifests = [
        MANIFEST,
        PROTOCOL_MANIFEST,
        DESKTOP_MANIFEST,
        PROFILE_MANIFEST,
        CAPSULE_MANIFEST,
        PLATFORM_MANIFEST,
        APP_MANIFEST,
    ];
    for (member, path) in [
        (2, "../draftyak-transport"),
        (3, "../draftyak-transport"),
        (4, "../draftyak-transport"),
        (5, "../draftyak-transport"),
        (6, "../../../crates/draftyak-transport"),
    ] {
        let consumer =
            format!("draftyak-transport = {{ path = \"{path}\", features = [\"mock-store\"] }}");
        let manifest = manifests[member];
        let check = |changed: &str| {
            let mut edited = manifests;
            edited[member] = changed;
            workspace_mock_store_scope(WORKSPACE, edited)
        };
        assert!(check(manifest));
        for section in [
            "[dev-dependencies]",
            "[target.'cfg(unix)'.dev-dependencies]",
        ] {
            assert!(check(&format!("{manifest}\n{section}\n{consumer}\n")));
        }
        for invalid in [
            format!("{manifest}\n[dependencies]\n{consumer}\n"),
            format!("{manifest}\n[target.'cfg(unix)'.dependencies]\n{consumer}\n"),
            format!("{manifest}\n[features]\ntest-store = [\"draftyak-transport/mock-store\"]\n"),
        ] {
            assert!(!check(&invalid));
        }
    }
}

#[test]
fn workspace_mock_inventory_refuses_unknown_missing_and_repeated_members() {
    let check = |workspace: &str| {
        workspace_mock_store_scope(
            workspace,
            [
                MANIFEST,
                PROTOCOL_MANIFEST,
                DESKTOP_MANIFEST,
                PROFILE_MANIFEST,
                CAPSULE_MANIFEST,
                PLATFORM_MANIFEST,
                APP_MANIFEST,
            ],
        )
    };
    assert!(check(WORKSPACE));
    for invalid in [
        WORKSPACE.replace(MEMBERS, &MEMBERS.replace(']', ", \"draftyak-future\"]")),
        WORKSPACE.replace(MEMBERS, &MEMBERS.replace(", \"../apps/app/src-tauri\"", "")),
        WORKSPACE.replace(
            MEMBERS,
            "members = [\"draftyak-protocol\", \"draftyak-transport\"]",
        ),
        format!("{WORKSPACE}\n{MEMBERS}\n"),
    ] {
        assert_ne!(invalid, WORKSPACE);
        assert!(!check(&invalid));
    }
}

struct Package<'a> {
    name: &'a str,
    version: &'a str,
    source: Option<&'a str>,
    dependencies: Vec<&'a str>,
}
type Node<'a> = (&'a str, &'a str);
type Graph<'a> = BTreeMap<Node<'a>, Vec<Node<'a>>>;

fn lock_packages(lock: &str) -> Option<Vec<Package<'_>>> {
    lock.split("[[package]]\n")
        .skip(1)
        .map(|block| {
            let field = |key: &str| {
                block.lines().find_map(|line| {
                    line.strip_prefix(key)?
                        .strip_prefix(" = \"")?
                        .strip_suffix('"')
                })
            };
            let dependencies = match block.split_once("dependencies = [\n") {
                None => Vec::new(),
                Some((_, rest)) => rest
                    .split_once("\n]")?
                    .0
                    .lines()
                    .map(|line| line.strip_prefix(" \"")?.strip_suffix("\","))
                    .collect::<Option<_>>()?,
            };
            Some(Package {
                name: field("name")?,
                version: field("version")?,
                source: field("source"),
                dependencies,
            })
        })
        .collect()
}
fn lock_graph<'a>(packages: &[Package<'a>]) -> Option<Graph<'a>> {
    let mut graph = Graph::new();
    for package in packages {
        let mut edges = Vec::new();
        for dependency in &package.dependencies {
            let mut parts = dependency.split(' ');
            let (name, version) = (parts.next()?, parts.next());
            let mut found = packages
                .iter()
                .filter(|p| p.name == name && version.is_none_or(|v| p.version == v));
            let target = found.next()?;
            if parts.next().is_some() || found.next().is_some() {
                return None;
            }
            edges.push((target.name, target.version));
        }
        if graph
            .insert((package.name, package.version), edges)
            .is_some()
        {
            return None;
        }
    }
    Some(graph)
}
fn needed_without<'a>(
    graph: &Graph<'a>,
    roots: &[Node<'a>],
    left_out: Option<&str>,
) -> BTreeSet<Node<'a>> {
    let mut needed = BTreeSet::new();
    let mut open = roots.to_vec();
    while let Some(node) = open.pop() {
        if Some(node.0) != left_out && needed.insert(node) {
            open.extend(&graph[&node]);
        }
    }
    needed
}
fn section<'a>(policy: &'a str, header: &str) -> Option<Vec<&'a str>> {
    let lines: Vec<_> = policy.lines().map(str::trim).collect();
    let mut starts = (0..lines.len()).filter(|index| lines[*index] == header);
    let start = starts.next()?;
    if starts.next().is_some() {
        return None;
    }
    Some(
        lines[start + 1..]
            .iter()
            .copied()
            .take_while(|line| !line.starts_with('['))
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .collect(),
    )
}
/// [advisories] holds the strict lines and one reasoned row for each accepted crate.
fn advisory_policy(policy: &str) -> bool {
    let Some(lines) = section(policy, "[advisories]") else {
        return false;
    };
    let Some(rows) = lines
        .strip_prefix(&ADVISORIES)
        .and_then(|rows| rows.strip_suffix(&["]"]))
    else {
        return false;
    };
    rows.len() == ACCEPTED.len()
        && rows.iter().zip(ACCEPTED).all(|(row, (id, name, version))| {
            row.strip_prefix(&format!("{{ id = \"{id}\", reason = \"{name} {version} "))
                .and_then(|row| row.strip_suffix("\" },"))
                .is_some_and(|reason| reason.len() > 20 && !reason.contains('"'))
        })
}

/// Checks the crates behind the Unix store, the audit policy and the store rows of the manifest.
/// Every problem is fixed text; an empty list means all of them match the records above.
fn scope_problems(lock: &str, policy: &str, manifest: &str) -> Vec<&'static str> {
    let Some(packages) = lock_packages(lock) else {
        return vec![UNRESOLVED];
    };
    let Some(graph) = lock_graph(&packages) else {
        return vec![UNRESOLVED];
    };
    let mut problems = Vec::new();
    let mut require = |ok: bool, problem: &'static str| {
        if !ok && !problems.contains(&problem) {
            problems.push(problem);
        }
    };
    let roots: Vec<Node> = packages
        .iter()
        .filter(|package| package.source.is_none())
        .map(|package| (package.name, package.version))
        .collect();
    require(
        roots.iter().map(|(name, _)| *name).eq([
            APP,
            "draftyak-desktop-pairing",
            PROFILE,
            "draftyak-protocol",
            CAPSULE,
            PLATFORM,
            "draftyak-transport",
        ]),
        MEMBERS_CHANGED,
    );
    let dependents = |wanted: &dyn Fn(&Node) -> bool| -> Vec<&str> {
        let mut found: Vec<_> = graph
            .iter()
            .filter(|(_, edges)| edges.iter().any(wanted))
            .map(|((dependent, _), _)| *dependent)
            .collect();
        found.dedup();
        found
    };
    // The app reaches the Unix store through the transport crate, and nothing else may.
    require(
        dependents(&|(name, _)| *name == "draftyak-transport") == [APP],
        ROUTES,
    );
    for (name, version, recorded) in STORE_GRAPH {
        let locked: Vec<_> = packages.iter().filter(|p| p.name == name).collect();
        if locked.is_empty() {
            require(false, LEFT_LOCK);
            continue;
        }
        let rows = STORE_GRAPH.iter().filter(|(row, ..)| *row == name);
        let same = locked
            .iter()
            .map(|p| p.version)
            .eq(rows.map(|(_, version, _)| *version));
        require(
            same && locked.iter().all(|p| p.source == Some(REGISTRY)),
            VERSION_OR_SOURCE,
        );
        if same {
            require(
                dependents(&|node| *node == (name, version)) == recorded,
                ROUTES,
            );
        }
    }
    let others: Vec<Node> = roots.into_iter().filter(|(name, _)| *name != APP).collect();
    let all_needed = needed_without(&graph, &others, None);
    // Only the app uses these crates, so what they need can't stand in for a listed store crate.
    let core: Vec<Node> = others
        .into_iter()
        .filter(|(name, _)| ![PROFILE, CAPSULE, PLATFORM].contains(name))
        .collect();
    let needed = needed_without(&graph, &core, None);
    let elsewhere = needed_without(&graph, &core, Some(UNIX_STORE_CRATE));
    require(
        needed.iter().all(|node| {
            elsewhere.contains(node)
                || STORE_GRAPH.iter().any(|(name, ..)| *name == node.0)
                || STORE_ONLY.contains(&node.0)
                || STORE_ONLY_VERSIONS.contains(node)
        }),
        UNRECORDED,
    );
    require(
        STORE_ONLY
            .iter()
            .all(|name| needed.iter().any(|(needed, _)| needed == name))
            && STORE_ONLY_VERSIONS.iter().all(|node| needed.contains(node)),
        LEFT_LOCK,
    );
    for (_, name, version) in ACCEPTED {
        let locked: Vec<_> = packages.iter().filter(|p| p.name == name).collect();
        require(!locked.is_empty(), LEFT_LOCK);
        require(
            locked
                .iter()
                .all(|p| p.version == version && p.source == Some(REGISTRY)),
            VERSION_OR_SOURCE,
        );
        require(all_needed.iter().all(|(needed, _)| *needed != name), ROUTES);
    }
    require(
        section(policy, "[graph]") == Some(vec!["all-features = true"]),
        GRAPH,
    );
    require(advisory_policy(policy), ADVISORY_POLICY);
    require(
        section(policy, "[sources]") == Some(SOURCES.to_vec()),
        SOURCES_CHANGED,
    );
    require(store_manifest_scope(manifest), STORE_SCOPE);
    problems
}

fn edit_package(lock: &str, name: &str, edit: impl Fn(&str) -> String) -> String {
    edit_block(lock, &format!("name = \"{name}\"\n"), edit)
}
fn edit_version(lock: &str, name: &str, version: &str, edit: impl Fn(&str) -> String) -> String {
    let start = format!("name = \"{name}\"\nversion = \"{version}\"\n");
    edit_block(lock, &start, edit)
}
fn edit_block(lock: &str, start: &str, edit: impl Fn(&str) -> String) -> String {
    assert_eq!(lock.matches(start).count(), 1, "{start} is locked once");
    lock.split("[[package]]\n")
        .map(|block| {
            if block.starts_with(start) {
                edit(block)
            } else {
                block.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("[[package]]\n")
}
fn without_package(lock: &str, name: &str, version: &str) -> String {
    let start = format!("name = \"{name}\"\nversion = \"{version}\"\n");
    let edges = [format!(" \"{name}\","), format!(" \"{name} {version}\",")];
    lock.split("[[package]]\n")
        .filter(|block| !block.starts_with(&start))
        .map(|block| {
            block
                .split_inclusive('\n')
                .filter(|line| !edges.iter().any(|edge| edge == line.trim_end()))
                .collect::<String>()
                .replace("dependencies = [\n]\n", "")
        })
        .collect::<Vec<_>>()
        .join("[[package]]\n")
}

#[test]
fn native_store_scope_matches_the_locked_graph_and_audit_policy() {
    let problems = scope_problems(LOCK, POLICY, MANIFEST);
    assert!(problems.is_empty(), "native-store scope: {problems:?}");
}

#[test]
fn native_store_scope_keeps_the_workspace_roots_and_desktop_routes_closed() {
    let check = |lock: &str| scope_problems(lock, POLICY, MANIFEST);
    assert!(check(LOCK).is_empty());
    let unknown = format!("{LOCK}\n[[package]]\nname = \"draftyak-future\"\nversion = \"0.0.0\"\n");
    assert_eq!(check(&unknown), [MEMBERS_CHANGED]);
    for root in ["draftyak-desktop-pairing", PROFILE, CAPSULE, PLATFORM] {
        let missing = without_package(LOCK, root, "0.0.0");
        assert_eq!(check(&missing), [MEMBERS_CHANGED]);
    }
    let no_app = without_package(LOCK, APP, "0.0.0");
    assert_eq!(check(&no_app), [MEMBERS_CHANGED, ROUTES]);
    let native_route = edit_package(LOCK, "draftyak-desktop-pairing", |block| {
        format!("{block}dependencies = [\n \"draftyak-transport\",\n]\n")
    });
    assert_ne!(native_route, LOCK);
    assert_eq!(check(&native_route), [ROUTES]);
    let direct = format!("dependencies = [\n \"{UNIX_STORE_CRATE}\",\n");
    for (old, new) in [
        ("dependencies = [\n", direct.as_str()),
        (" \"draftyak-transport\",\n", ""),
    ] {
        let app_route = edit_package(LOCK, APP, |block| block.replacen(old, new, 1));
        assert_ne!(app_route, LOCK);
        assert_eq!(check(&app_route), [ROUTES], "{new}");
    }
}
#[test]
fn native_store_scope_fails_when_the_affected_graph_changes() {
    let check = |lock: &str| scope_problems(lock, POLICY, MANIFEST);
    let widened = |name: &str| {
        let edge = format!("dependencies = [\n \"{name}\",\n");
        edit_package(LOCK, "draftyak-protocol", |block| {
            block.replacen("dependencies = [\n", &edge, 1)
        })
    };
    for (name, version, _) in STORE_GRAPH {
        let twice = STORE_GRAPH.iter().filter(|(row, ..)| *row == name).count() > 1;
        let removed = without_package(LOCK, name, version);
        let gone = if twice { VERSION_OR_SOURCE } else { LEFT_LOCK };
        assert!(check(&removed).contains(&gone), "{name}");
        let bumped = edit_version(LOCK, name, version, |block| {
            block.replacen(&format!("\"{version}\""), "\"99.0.0\"", 1)
        })
        .replace(
            &format!(" \"{name} {version}\",\n"),
            &format!(" \"{name} 99.0.0\",\n"),
        );
        assert_eq!(check(&bumped), [VERSION_OR_SOURCE], "{name}");
        let moved = edit_version(LOCK, name, version, |block| {
            block.replacen(REGISTRY, "registry+https://example.invalid/index", 1)
        });
        assert_eq!(check(&moved), [VERSION_OR_SOURCE], "{name}");
        let edge = if twice {
            format!("{name} {version}")
        } else {
            name.to_owned()
        };
        assert_eq!(check(&widened(&edge)), [ROUTES], "{name}");
    }
    assert_eq!(check(&widened("draftyak-transport")), [ROUTES]);
    let packages = lock_packages(LOCK).unwrap();
    let graph = lock_graph(&packages).unwrap();
    let needed = needed_without(&graph, &[("draftyak-transport", "0.0.0")], None);
    for name in STORE_ONLY {
        // The app's own version of the same crate stays and must not stand in for the store's.
        let mut versions = needed.iter().filter(|(needed, _)| *needed == name);
        let (Some((_, version)), None) = (versions.next(), versions.next()) else {
            panic!("the transport must need one version of {name}");
        };
        let removed = without_package(LOCK, name, version);
        assert_eq!(check(&removed), [LEFT_LOCK], "{name}");
    }
    for (name, version) in STORE_ONLY_VERSIONS {
        let newer = LOCK
            .replace(
                &format!("name = \"{name}\"\nversion = \"{version}\"\n"),
                &format!("name = \"{name}\"\nversion = \"99.0.0\"\n"),
            )
            .replace(
                &format!(" \"{name} {version}\",\n"),
                &format!(" \"{name} 99.0.0\",\n"),
            );
        assert_eq!(check(&newer), [UNRECORDED, LEFT_LOCK], "{name}");
    }
    assert!(
        check(&widened("uuid")).is_empty(),
        "a listed crate may gain another user"
    );
    // Only the app needs dunce so far.
    let shared = edit_package(LOCK, "zbus", |block| {
        block.replacen("dependencies = [\n", "dependencies = [\n \"dunce\",\n", 1)
    });
    assert_ne!(shared, LOCK);
    assert_eq!(check(&shared), [UNRECORDED]);
    let grown = edit_package(LOCK, "zbus", |block| {
        block.replacen(
            "dependencies = [\n",
            "dependencies = [\n \"dytest-bus\",\n",
            1,
        )
    });
    let added = format!(
        "{grown}\n[[package]]\nname = \"dytest-bus\"\nversion = \"1.0.0\"\nsource = \"{REGISTRY}\"\n"
    );
    assert_eq!(check(&added), [UNRECORDED]);
    let duplicated = format!(
        "{}\n[[package]]\nname = \"zbus\"\nversion = \"5.19.0\"\nsource = \"{REGISTRY}\"\n",
        LOCK.replace(" \"zbus\",\n", " \"zbus 6.10.0\",\n")
    );
    assert_eq!(check(&duplicated), [VERSION_OR_SOURCE]);
    let narrowed = edit_package(LOCK, "secret-service", |block| {
        block.replacen(" \"zbus\",\n", "", 1)
    });
    assert_eq!(check(&narrowed), [ROUTES]);
    let joined = format!("{LOCK}\n[[package]]\nname = \"draftyak-future\"\nversion = \"0.0.0\"\n");
    assert_eq!(check(&joined), [MEMBERS_CHANGED]);
    let dangling = LOCK.replacen(" \"zbus\",\n", " \"zbus 9.9.9\",\n", 1);
    assert_eq!(check(&dangling), [UNRESOLVED]);
}
#[test]
fn accepted_advisories_hold_only_for_their_exact_crates_below_the_desktop_app() {
    let check = |lock: &str| scope_problems(lock, POLICY, MANIFEST);
    for (_, name, version) in ACCEPTED {
        let removed = without_package(LOCK, name, version);
        assert_eq!(check(&removed), [LEFT_LOCK], "{name}");
        let bumped = edit_package(LOCK, name, |block| {
            block.replacen(&format!("\"{version}\""), "\"99.0.0\"", 1)
        });
        assert_eq!(check(&bumped), [VERSION_OR_SOURCE], "{name}");
        let moved = edit_package(LOCK, name, |block| {
            block.replacen(REGISTRY, "registry+https://example.invalid/index", 1)
        });
        assert_eq!(check(&moved), [VERSION_OR_SOURCE], "{name}");
        let duplicated = format!(
            "{}\n[[package]]\nname = \"{name}\"\nversion = \"99.0.0\"\nsource = \"{REGISTRY}\"\n",
            LOCK.replace(
                &format!(" \"{name}\",\n"),
                &format!(" \"{name} {version}\",\n")
            )
        );
        assert_eq!(check(&duplicated), [VERSION_OR_SOURCE], "{name}");
        for member in [
            PROFILE,
            CAPSULE,
            PLATFORM,
            "draftyak-protocol",
            "draftyak-transport",
        ] {
            let edge = format!("dependencies = [\n \"{name}\",\n");
            let elsewhere = edit_package(LOCK, member, |block| {
                block.replacen("dependencies = [\n", &edge, 1)
            });
            assert_eq!(check(&elsewhere), [ROUTES], "{name} below {member}");
        }
    }
}
#[test]
fn native_store_scope_fails_when_the_audit_policy_or_store_target_changes() {
    let check = |policy: &str, manifest: &str| scope_problems(LOCK, policy, manifest);
    let ignore = "ignore = [\n";
    let row = |id: &str| {
        let mut lines = POLICY.split_inclusive('\n');
        lines.find(|line| line.contains(id)).unwrap()
    };
    let [glib, macros] = ACCEPTED.map(|(id, ..)| row(id));
    for (policy, problem) in [
        (
            POLICY.replacen(
                ignore,
                &format!("{ignore}    {{ id = \"RUSTSEC-2026-0370\", reason = \"DYTEST renewed until 2027-01-31T23:59:59Z\" }},\n"),
                1,
            ),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen(ignore, &format!("{ignore}    \"RUSTSEC-2026-0001\",\n"), 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen(ignore, &format!("{ignore}    {{ crate = \"zbus@6.10.0\" }},\n"), 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen(&format!("{ignore}{glib}{macros}]\n"), "", 1),
            ADVISORY_POLICY,
        ),
        (POLICY.replacen(glib, "", 1), ADVISORY_POLICY),
        (
            POLICY.replacen(macros, &format!("{macros}{macros}"), 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen("RUSTSEC-2024-0429", "RUSTSEC-2026-0001", 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen("\"glib 0.18.5 ", "\"glib 0.18.6 ", 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen("unmaintained = \"all\"", "unmaintained = \"workspace\"", 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen("unsound = \"all\"", "unsound = \"none\"", 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen("yanked = \"deny\"", "yanked = \"warn\"", 1),
            ADVISORY_POLICY,
        ),
        (
            POLICY.replacen("[graph]\nall-features = true\n", "", 1),
            GRAPH,
        ),
        (
            POLICY.replacen(
                "all-features = true",
                "all-features = true\ntargets = [\"x86_64-pc-windows-msvc\"]",
                1,
            ),
            GRAPH,
        ),
        (
            POLICY.replacen(
                "allow-git = []",
                "allow-git = [\"https://example.invalid/dytest\"]",
                1,
            ),
            SOURCES_CHANGED,
        ),
    ] {
        assert_ne!(policy, POLICY);
        assert_eq!(check(&policy, MANIFEST), [problem]);
    }
    for manifest in [
        MANIFEST.replacen(
            UNIX_TARGET,
            "[target.'cfg(target_os = \"linux\")'.dependencies]",
            1,
        ),
        MANIFEST.replacen("default = []", "default = [\"native-store\"]", 1),
        MANIFEST.replacen("\"crypto-rust\"", "\"crypto-rust\", \"rt-tokio\"", 1),
        MANIFEST.replacen(
            MACOS_TARGET,
            "[target.'cfg(any(target_os = \"macos\", target_os = \"ios\"))'.dependencies]",
            1,
        ),
        MANIFEST.replacen(
            "mock-store = []",
            "mock-store = []\nextra = [\"zbus-secret-service-keyring-store/rt-tokio\"]",
            1,
        ),
    ] {
        assert_ne!(manifest, MANIFEST);
        assert_eq!(check(POLICY, &manifest), [STORE_SCOPE]);
    }
}
