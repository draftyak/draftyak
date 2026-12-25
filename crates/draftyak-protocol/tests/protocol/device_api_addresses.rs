use draftyak_protocol::{device_api as api, hash::jcs_sha256};
use serde_json::{Value, json};
use std::net::Ipv6Addr;

const BIND: &str = "access.bind-address-add";
const ADVERTISE: &str = "access.advertised-addresses-set";

fn asks(kind: &str, member: &str, wanted: Value) -> bool {
    let mut request = json!({"kind":kind,"ids":[]});
    request[member] = wanted;
    api::check_schema("OperationRequest", &request)
}
fn binds(address: &str) -> bool {
    asks(BIND, "address", json!(address))
}
fn advertises(address: &str) -> bool {
    asks(ADVERTISE, "addresses", json!([address]))
}
fn hosts(count: usize) -> Vec<String> {
    (1..=count).map(|n| format!("10.0.0.{n}:8443")).collect()
}
// The subject passes in its own schema and in a review alike.
fn reviewed(kind: &str, schema: &str, subject: &Value) -> bool {
    let review = json!({"id":"01JAZ3W3B6Q8M2V0G5T9K4X7RJ","kind":kind,
        "digest":jcs_sha256(subject).unwrap(),"subject":subject,
        "expiresAt":1_760_806_920_000_u64,"remainingMs":120000});
    let valid = api::check_schema(schema, subject);
    assert_eq!(api::check_schema("OperationReview", &review), valid);
    valid
}

#[test]
fn an_ipv6_address_is_taken_only_as_the_parsed_address_prints_it() {
    let values = [0x2001, 0xdb8, 0xa, 0xb0, 0xc00, 0xd, 0xe1, 0xf];
    for mask in 0..256 {
        let groups: [u16; 8] =
            std::array::from_fn(|i| if mask & (128 >> i) == 0 { 0 } else { values[i] });
        let text = Ipv6Addr::from(groups).to_string();
        let full = groups.map(|group| format!("{group:x}")).join(":");
        // Without its first group the address is in the reserved ::/8.
        let exact = mask >= 128;
        for (host, valid) in [
            (text.clone(), exact),
            (text.to_uppercase(), exact && text == text.to_uppercase()),
            (full.clone(), exact && full == text),
        ] {
            let address = format!("[{host}]:8443");
            assert_eq!(binds(&address), valid, "{address}");
            assert_eq!(advertises(&address), valid, "{address}");
        }
    }
}

#[test]
fn no_spelling_opens_every_interface_or_hides_an_ipv4_address() {
    for host in [
        "0.0.0.0",
        "0",
        "0x0",
        "*",
        "localhost.",
        "[::]",
        "[::0.0.0.0]",
        "[::ffff:0:0]",
        "[::ffff:0.0.0.0]",
        "[::ffff:192.168.1.20]",
        "[::ffff:c0a8:114]",
        "[::192.168.1.20]",
        "[::c0a8:114]",
        "[::2]",
        "[::ffff:0:c0a8:114]",
        "[64:ff9b::c0a8:114]",
        "[ff::1]",
        "[ff02::1]",
        "[fe80::1%eth0]",
        "[192.168.1.20]",
        "::1",
    ] {
        let address = format!("{host}:8443");
        assert!(!binds(&address) && !advertises(&address), "{host}");
    }
    for loopback in ["[::1]:8443", "127.0.0.1:8443"] {
        assert!(binds(loopback) && advertises(loopback), "{loopback}");
    }
    for outside in ["hub.home.arpa:8443", "10.0.0.1:1023", "[100::1]:1"] {
        assert!(advertises(outside) && !binds(outside), "{outside}");
    }
    assert!(binds("10.0.0.1:1024") && binds("[100::1]:65535"));
}

#[test]
fn a_request_carries_the_wanted_value_alone() {
    let address = json!("10.0.0.1:8443");
    for (kind, member, wanted) in [
        (BIND, "address", address.clone()),
        (ADVERTISE, "addresses", json!([address])),
    ] {
        let mut full = json!({"kind":kind,"ids":[]});
        assert!(!api::check_schema("OperationRequest", &full), "{kind}");
        full[member] = wanted;
        assert!(api::check_schema("OperationRequest", &full), "{kind}");
        for (field, value) in [
            ("ids", json!(["01JAZ3W3B6Q8M2V0G5T9K4X7RF"])),
            ("current", json!([])),
            ("kind", json!("access.exposure-enable")),
            (member, Value::Null),
            (member, json!([[address]])),
        ] {
            let mut changed = full.clone();
            changed[field] = value;
            assert!(
                !api::check_schema("OperationRequest", &changed),
                "{kind} {field}"
            );
        }
    }
}

#[test]
fn address_reviews_hold_only_a_change_within_eight_addresses() {
    let bind = |current: Value, address: &str| {
        let subject = json!({"current":current,"address":address});
        reviewed(BIND, "AdminBindAddressSubject", &subject)
    };
    let advertise = |current: Value, addresses: Value| {
        let subject = json!({"current":current,"addresses":addresses});
        reviewed(ADVERTISE, "AdminAdvertisedAddressesSubject", &subject)
    };
    for count in 0..=9 {
        assert_eq!(bind(json!(hosts(count)), "[::1]:8443"), count < 8);
        assert_eq!(
            advertise(json!(["[::1]:8443"]), json!(hosts(count))),
            count <= 8
        );
        assert_eq!(
            advertise(json!(hosts(count)), json!(["[::1]:8443"])),
            count <= 8
        );
    }
    let two = hosts(2);
    assert!(!bind(json!(two), &two[1]));
    assert!(!bind(json!([two[0], two[0]]), &two[1]));
    assert!(!bind(json!(["hub.home.arpa:8443"]), &two[1]));
    assert!(advertise(json!(two), json!([two[1], two[0]])));
    assert!(!advertise(json!(two), json!(two)));
    assert!(!advertise(json!([]), json!([])));
    assert!(!advertise(json!([]), json!([two[0], two[0]])));
    let foreign = json!({"current":[],"address":two[0]});
    assert!(!reviewed(
        ADVERTISE,
        "AdminAdvertisedAddressesSubject",
        &foreign
    ));
}
