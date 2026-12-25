use draftyak_protocol::device_api as api;
use serde_json::{Value, json};

const ROUTE: &str = "operation-secret";

fn characters() -> impl Iterator<Item = char> {
    (0..0x180_u32)
        .chain([
            0x2024, 0x2028, 0x2029, 0x3002, 0xfeff, 0xff0f, 0xff24, 0x1f511,
        ])
        .filter_map(char::from_u32)
}

fn takes_endpoint(endpoint: &str) -> bool {
    api::check_schema(
        "AdminSecretSetSubject",
        &json!({
            "v": 1,
            "intent": "set",
            "instanceId": "01JAZ3W3B6Q8M2V0G5T9K4X7RC",
            "configurationRevision": 1,
            "pluginId": "ai-chat-completions",
            "providerName": "DYTEST provider",
            "endpoint": endpoint,
            "profile": "chat-completions-v1",
        }),
    )
}

#[test]
fn a_secret_takes_every_visible_ascii_character_and_no_other() {
    let mut taken = 0;
    for character in characters() {
        let visible = ('!'..='~').contains(&character);
        taken += u32::from(visible);
        for secret in [
            format!("{character}"),
            format!("x{character}"),
            format!("{character}x"),
        ] {
            let body = json!({ "secret": secret });
            assert_eq!(
                api::check_route_request(ROUTE, Some(&body)),
                visible,
                "{character:?}"
            );
            let received = serde_json::to_vec(&body).unwrap();
            assert_eq!(
                api::check_route_request_bytes(ROUTE, Some(&received)),
                visible,
                "{character:?}"
            );
        }
    }
    assert_eq!(taken, 94);
}

#[test]
fn the_longest_secret_fits_and_a_larger_body_is_refused_before_it_is_read() {
    let body = |secret: String| serde_json::to_vec(&json!({ "secret": secret })).unwrap();
    let longest = body("\\".repeat(8192));
    assert_eq!(longest.len(), 16_397);
    assert!(api::check_route_request_bytes(ROUTE, Some(&longest)));
    assert!(!api::check_route_request_bytes(
        ROUTE,
        Some(&body("x".repeat(8193)))
    ));
    let escaped = format!("{{\"secret\":\"{}\"}}", "\\u0078".repeat(8192));
    let read: Value = serde_json::from_str(&escaped).unwrap();
    assert!(api::check_schema("OperationSecret", &read));
    assert!(!api::check_route_length(ROUTE, "request", escaped.len()));
    assert!(!api::check_route_request_bytes(
        ROUTE,
        Some(escaped.as_bytes())
    ));
}

#[test]
fn an_endpoint_takes_exactly_the_listed_characters_in_its_host_and_path() {
    let (mut hosts, mut paths) = (0, 0);
    for character in characters() {
        let host = character.is_ascii_lowercase() || character.is_ascii_digit();
        let host = host || "-.".contains(character);
        // A slash ends the host, so what follows it is read as the path.
        let endpoint = format!("https://a{character}b.test/v1");
        assert_eq!(
            takes_endpoint(&endpoint),
            host || character == '/',
            "{character:?}"
        );
        hosts += u32::from(host);
        let path = character.is_ascii_alphanumeric() || "-._~!$&'()*+,;=:@/".contains(character);
        let endpoint = format!("https://api.example.test/v{character}1");
        assert_eq!(takes_endpoint(&endpoint), path, "{character:?}");
        paths += u32::from(path);
    }
    assert_eq!((hosts, paths), (38, 80));
}

#[test]
fn an_endpoint_port_is_written_only_when_it_is_not_443() {
    assert!(takes_endpoint("https://api.example.test/v1"));
    for port in 0..=65_700_u32 {
        assert_eq!(
            takes_endpoint(&format!("https://api.example.test:{port}/v1")),
            (1..=65_535).contains(&port) && port != 443,
            "{port}"
        );
    }
}

#[test]
fn a_key_goes_only_over_https_to_the_owners_own_machine_and_network_too() {
    assert!(!takes_endpoint("http://api.example.test:443/v1"));
    for address in [
        "api.example.test",
        "localhost:11434",
        "127.0.0.1:11434",
        "10.0.0.5:8000",
        "172.16.0.5:8000",
        "192.168.1.20:8000",
        "[::1]:11434",
        "[fd7a:115c:a1e0::1]:8000",
    ] {
        assert!(
            takes_endpoint(&format!("https://{address}/v1")),
            "{address}"
        );
        assert!(
            !takes_endpoint(&format!("http://{address}/v1")),
            "{address}"
        );
    }
}
