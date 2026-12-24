use std::collections::BTreeSet;

const MANIFEST: &str = include_str!("../Cargo.toml");
const LOCK: &str = include_str!("../../Cargo.lock");
const FUTURES: &str = "futures-util = { version = \"=0.3.34\", default-features = false, features = [\"std\", \"sink\"] }";
const WEBSOCKET: &str = "tokio-tungstenite = { version = \"=0.30.0\", default-features = false, features = [\"handshake\"] }";
const PINS: [(&str, &str); 12] = [
    ("tokio-tungstenite", "0.30.0"),
    ("tungstenite", "0.30.0"),
    ("futures-util", "0.3.34"),
    ("futures-sink", "0.3.34"),
    ("futures-task", "0.3.34"),
    ("slab", "0.4.12"),
    ("sha1", "0.11.0"),
    ("digest", "0.11.3"),
    ("sha2", "0.11.1"),
    ("crypto-common", "0.2.2"),
    ("block-buffer", "0.12.1"),
    ("cpufeatures", "0.3.1"),
];
// Older copies that only the desktop app brings. The transport must never reach them.
const DESKTOP_COPIES: [(&str, &str); 5] = [
    ("digest", "0.10.7"),
    ("sha2", "0.10.9"),
    ("crypto-common", "0.1.7"),
    ("block-buffer", "0.10.4"),
    ("cpufeatures", "0.2.17"),
];

fn exact_stream_dependencies(manifest: &str) -> bool {
    [("futures-util", FUTURES), ("tokio-tungstenite", WEBSOCKET)]
        .into_iter()
        .all(|(name, required)| {
            let rows: Vec<_> = manifest
                .lines()
                .map(str::trim)
                .filter(|line| {
                    line.split_once('=')
                        .is_some_and(|(key, _)| key.trim() == name)
                })
                .collect();
            rows == [required]
        })
}

fn versions<'a>(lock: &'a str, name: &str) -> Vec<&'a str> {
    lock.split("[[package]]")
        .skip(1)
        .filter(|block| {
            block
                .lines()
                .any(|line| line == format!("name = \"{name}\""))
        })
        .filter_map(|block| {
            block
                .lines()
                .find_map(|line| line.strip_prefix("version = \"")?.strip_suffix('"'))
        })
        .collect()
}

fn transport_packages(lock: &str) -> BTreeSet<(&str, &str)> {
    let packages: Vec<_> = lock
        .split("[[package]]")
        .skip(1)
        .map(|block| {
            let field = |key: &str| {
                block
                    .lines()
                    .find_map(|line| line.strip_prefix(key)?.strip_suffix('"'))
            };
            let dependencies: Vec<_> = block
                .lines()
                .filter_map(|line| line.strip_prefix(" \"")?.strip_suffix("\","))
                .collect();
            (field("name = \""), field("version = \""), dependencies)
        })
        .collect();
    let mut reached = BTreeSet::new();
    let mut open = vec!["draftyak-transport"];
    while let Some(reference) = open.pop() {
        let mut parts = reference.split(' ');
        let (name, version) = (parts.next(), parts.next());
        for (found, locked, dependencies) in &packages {
            if *found == name
                && (version.is_none() || *locked == version)
                && let (Some(found), Some(locked)) = (*found, *locked)
                && reached.insert((found, locked))
            {
                open.extend(dependencies);
            }
        }
    }
    reached
}

fn wrong_pins(lock: &str) -> Vec<&'static str> {
    let reached = transport_packages(lock);
    PINS.into_iter()
        .filter(|(name, version)| {
            let recorded = DESKTOP_COPIES
                .iter()
                .chain([&(*name, *version)])
                .filter(|(copy, _)| copy == name)
                .map(|(_, version)| *version)
                .collect::<Vec<_>>();
            let used = reached
                .iter()
                .filter(|(found, _)| found == name)
                .map(|(_, version)| *version);
            versions(lock, name) != recorded || !used.eq([*version])
        })
        .map(|(name, _)| name)
        .collect()
}

#[test]
fn exact_websocket_pins_keep_handshake_only_and_no_second_tls_route() {
    assert!(exact_stream_dependencies(MANIFEST));
    let wrong = wrong_pins(LOCK);
    assert!(
        wrong.is_empty(),
        "missing, changed or duplicated pins: {wrong:?}"
    );
    for forbidden in [
        "native-tls",
        "tokio-native-tls",
        "openssl",
        "openssl-sys",
        "rustls-native-certs",
        "rustls-platform-verifier",
        "webpki-roots",
        "webpki-root-certs",
        "aws-lc-rs",
        "aws-lc-sys",
    ] {
        assert!(
            versions(LOCK, forbidden).is_empty(),
            "forbidden TLS/root route: {forbidden}"
        );
    }
}

#[test]
fn guard_refuses_pin_ranges_changed_versions_defaults_and_tls_root_features() {
    for invalid in [
        MANIFEST.replace("=0.30.0", "0.30.0"),
        MANIFEST.replace("=0.30.0", "=0.30.1"),
        MANIFEST.replace("=0.3.34", "0.3.34"),
        MANIFEST.replace("=0.3.34", "=0.3.35"),
        MANIFEST.replace(
            WEBSOCKET,
            &WEBSOCKET.replace("default-features = false", "default-features = true"),
        ),
        MANIFEST.replace(
            WEBSOCKET,
            &WEBSOCKET.replace("[\"handshake\"]", "[\"handshake\", \"native-tls\"]"),
        ),
        MANIFEST.replace(
            WEBSOCKET,
            &WEBSOCKET.replace(
                "[\"handshake\"]",
                "[\"handshake\", \"rustls-tls-webpki-roots\"]",
            ),
        ),
        MANIFEST.replace(
            FUTURES,
            &FUTURES.replace(
                "[\"std\", \"sink\"]",
                "[\"std\", \"sink\", \"async-await-macro\"]",
            ),
        ),
        format!("{MANIFEST}\n{WEBSOCKET}\n"),
    ] {
        assert!(!exact_stream_dependencies(&invalid));
    }
    let older = format!("{LOCK}\n[[package]]\nname = \"sha1\"\nversion = \"0.10.6\"\n");
    assert_eq!(wrong_pins(&older), ["sha1"]);
    let duplicate = format!("{LOCK}\n[[package]]\nname = \"digest\"\nversion = \"0.10.6\"\n");
    assert_eq!(wrong_pins(&duplicate), ["digest"]);
}

#[test]
fn guard_refuses_a_transport_route_to_an_older_desktop_copy() {
    let sha1 = LOCK
        .split("[[package]]")
        .find(|block| block.lines().any(|line| line == "name = \"sha1\""))
        .expect("locked sha1");
    let rerouted = sha1.replace("\"digest 0.11.3\"", "\"digest 0.10.7\"");
    assert_ne!(rerouted, sha1);
    assert_eq!(
        wrong_pins(&LOCK.replace(sha1, &rerouted)),
        ["digest", "crypto-common", "block-buffer"]
    );
    let copy = LOCK
        .split("[[package]]")
        .find(|block| {
            block.lines().any(|line| line == "name = \"digest\"")
                && block.lines().any(|line| line == "version = \"0.10.7\"")
        })
        .expect("locked desktop copy");
    let changed = copy.replace("version = \"0.10.7\"", "version = \"0.10.8\"");
    assert_eq!(wrong_pins(&LOCK.replace(copy, &changed)), ["digest"]);
}
