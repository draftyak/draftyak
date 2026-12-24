use draftyak_protocol::{device_api as api, hash::jcs_sha256};
use serde_json::{Value, json};

#[test]
fn the_first_fifteen_routes_stay_as_they_were() {
    assert_eq!(api::DEVICE_API_ROUTES[14].id, "events");
    assert_eq!(
        jcs_sha256(&json!(&api::DEVICE_API_ROUTES[..15])).unwrap(),
        "95129043c8e8df83b686a1e601e7bfd4aab65898f77c2b246913998e2cc5462a"
    );
}

#[test]
fn every_device_operation_lists_its_own_known_error_codes() {
    let after: Vec<&str> = api::DEVICE_API_ROUTES[15..].iter().map(|r| r.id).collect();
    let listed: Vec<&str> = api::DEVICE_API_ROUTE_ERRORS.iter().map(|e| e.0).collect();
    assert_eq!(after, listed);
    for (route, codes) in api::DEVICE_API_ROUTE_ERRORS {
        for (i, code) in codes.iter().enumerate() {
            assert!(!codes[..i].contains(code), "{route}: {code} repeats");
            assert!(
                api::DEVICE_API_ERRORS
                    .iter()
                    .any(|(known, _)| known == code),
                "{route}: {code} is unknown"
            );
        }
    }
}

#[test]
fn no_device_operation_takes_a_value_that_is_not_an_object() {
    for (route, _) in api::DEVICE_API_ROUTE_ERRORS {
        for value in [Value::Null, json!([]), json!("text"), json!(1), json!([{}])] {
            assert!(!api::check_route_response(route, &value), "{route}");
            assert!(!api::check_route_request(route, Some(&value)), "{route}");
        }
    }
}
