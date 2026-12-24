use draftyak_protocol::{
    device_api::{self as api, backup},
    hash::jcs_sha256,
    sign::{base64url_decode, base64url_encode},
};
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

#[test]
fn a_backup_file_of_any_size_is_rebuilt_from_exactly_its_parts() {
    const ID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const DEVICE: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    let part_bytes = usize::try_from(backup::BACKUP_PART_BYTES).unwrap();
    for length in [
        1,
        part_bytes - 1,
        part_bytes,
        part_bytes + 1,
        2 * part_bytes + 77,
    ] {
        let bytes: Vec<u8> = (0..length).map(|i| (i % 251) as u8).collect();
        let file = json!({"state":"ready","id":ID,"device":DEVICE,"byteLength":length,
            "sha256":"a".repeat(64),"remainingMs":1000});
        assert!(backup::check_backup_file(
            &file,
            &json!({"operation":ID,"device":DEVICE})
        ));
        assert!(!backup::check_backup_file(
            &file,
            &json!({"operation":ID,"device":ID})
        ));
        let ask = |offset: usize| {
            let request = json!({"id":ID,"offset":offset});
            assert!(api::check_route_request("backup-part", Some(&request)));
            let end = length.min(offset + part_bytes);
            let part = json!({"id":ID,"offset":offset,
                "data":base64url_encode(&bytes[offset..end])});
            assert!(api::check_route_response_bytes(
                "backup-part",
                &serde_json::to_vec(&part).unwrap()
            ));
            assert!(backup::check_backup_part(&part, &request, &file));
            base64url_decode(part["data"].as_str().unwrap()).unwrap()
        };
        let mut saved = Vec::new();
        while saved.len() < length {
            saved.extend(ask(saved.len()));
        }
        // The device compares the whole file before its last request lets the hub delete it.
        assert_eq!(saved, bytes);
        assert!(ask(length).is_empty());
    }
}
