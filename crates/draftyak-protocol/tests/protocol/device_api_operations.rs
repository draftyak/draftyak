use draftyak_protocol::{
    device_api::{self as api, backup, export, plugins},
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

#[test]
fn both_files_of_an_export_are_rebuilt_from_exactly_their_parts() {
    const ID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const DEVICE: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    let part_bytes = usize::try_from(export::EXPORT_PART_BYTES).unwrap();
    for (mail, lines) in [
        (1, 1),
        (part_bytes - 1, 2 * part_bytes),
        (part_bytes, part_bytes),
        (part_bytes + 1, part_bytes - 1),
        (2 * part_bytes + 77, part_bytes + 5),
    ] {
        let bytes = |length: usize, step: usize| -> Vec<u8> {
            (0..length).map(|i| (i % step) as u8).collect()
        };
        let files = [("mbox", bytes(mail, 251)), ("metadata", bytes(lines, 241))];
        let status = json!({"state":"ready","id":ID,"device":DEVICE,"remainingMs":1000,
            "messages":1200,"bodies":300,"files":files.iter().map(|(file, bytes)| json!({"file":file,
                "byteLength":bytes.len(),"sha256":"a".repeat(64)})).collect::<Vec<_>>()});
        for (device, channel, valid) in [
            (DEVICE, "email", true),
            (DEVICE, "chat", false),
            (ID, "email", false),
        ] {
            let context = json!({"operation":ID,"device":device,"channel":channel});
            assert_eq!(export::check_export_status(&status, &context), valid);
        }
        let ask = |file: &str, bytes: &[u8], offset: usize| {
            let request = json!({"id":ID,"file":file,"offset":offset});
            assert!(api::check_route_request("export-part", Some(&request)));
            let end = bytes.len().min(offset + part_bytes);
            let part = json!({"id":ID,"file":file,"offset":offset,
                "data":base64url_encode(&bytes[offset..end])});
            assert!(api::check_route_response_bytes(
                "export-part",
                &serde_json::to_vec(&part).unwrap()
            ));
            export::check_export_part(&part, &request, &status)
                .then(|| base64url_decode(part["data"].as_str().unwrap()).unwrap())
        };
        for (file, bytes) in &files {
            let mut saved = Vec::new();
            while saved.len() < bytes.len() {
                saved.extend(ask(file, bytes, saved.len()).unwrap());
            }
            assert_eq!(&saved, bytes);
            // Both files are compared before the last request, at the end of the last file.
            let end = ask(file, bytes, bytes.len());
            assert_eq!(end, (*file == "metadata").then(Vec::new));
        }
    }
}

#[test]
fn a_chat_account_has_one_file_in_which_every_message_has_its_body() {
    const ID: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    let part_bytes = export::EXPORT_PART_BYTES;
    let largest = export::EXPORT_FILE_MAX_BYTES;
    let file =
        |file: &str, length: u64| json!({"file":file,"byteLength":length,"sha256":"a".repeat(64)});
    let status = |messages: u64, bodies: u64, files: Vec<Value>| {
        json!({"state":"ready","id":ID,"device":"01ARZ3NDEKTSV4RRFFQ69G5FAW","messages":messages,
            "bodies":bodies,"files":files,"remainingMs":1000})
    };
    let messages = || file("messages", 1);
    for (value, valid) in [
        (status(1200, 1200, vec![messages()]), true),
        (status(0, 0, vec![messages()]), true),
        (status(1200, 1199, vec![messages()]), false),
        (status(1200, 1200, vec![file("messages", largest)]), true),
        (
            status(1200, 1200, vec![file("messages", largest + 1)]),
            false,
        ),
        (status(1200, 1200, vec![messages(), messages()]), false),
        (
            status(1200, 1200, vec![messages(), file("metadata", 1)]),
            false,
        ),
        (status(1200, 1200, vec![file("mbox", 1), messages()]), false),
    ] {
        assert_eq!(
            api::check_route_response("export-status", &value),
            valid,
            "{value}"
        );
    }

    let chat = status(1200, 1200, vec![file("messages", part_bytes + 7)]);
    let mail = status(
        1200,
        300,
        vec![
            file("mbox", part_bytes + 7),
            file("metadata", part_bytes + 7),
        ],
    );
    let answered = |status: &Value, kind: &str, offset: u64, bytes: u64| {
        let request = json!({"id":ID,"file":kind,"offset":offset});
        assert!(api::check_route_request("export-part", Some(&request)));
        let data = base64url_encode(&vec![0; usize::try_from(bytes).unwrap()]);
        let part = json!({"id":ID,"file":kind,"offset":offset,"data":data});
        export::check_export_part(&part, &request, status)
    };
    assert!(answered(&chat, "messages", 0, part_bytes));
    assert!(answered(&chat, "messages", part_bytes, 7));
    // It is the last file, so the request that lets the hub delete it stands at its end.
    assert!(answered(&chat, "messages", part_bytes + 7, 0));
    assert!(!answered(&chat, "messages", part_bytes, 6));
    for kind in ["mbox", "metadata"] {
        assert!(!answered(&chat, kind, 0, part_bytes));
        assert!(!answered(&chat, kind, part_bytes + 7, 0));
    }
    assert!(!answered(&mail, "messages", 0, part_bytes));
    assert!(!answered(&mail, "messages", part_bytes + 7, 0));
}

#[test]
fn an_export_lists_the_mail_and_then_the_metadata_up_to_the_largest_size() {
    let file =
        |file: &str, length: u64| json!({"file":file,"byteLength":length,"sha256":"a".repeat(64)});
    let largest = export::EXPORT_FILE_MAX_BYTES;
    for (files, valid) in [
        (vec![file("mbox", largest), file("metadata", largest)], true),
        (vec![file("mbox", largest + 1), file("metadata", 1)], false),
        (vec![file("mbox", 1), file("metadata", largest + 1)], false),
        (vec![file("metadata", 1), file("mbox", 1)], false),
        (vec![file("mbox", 1), file("mbox", 1)], false),
        (vec![file("mbox", 1)], false),
    ] {
        let status = json!({"state":"ready","id":"01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "device":"01ARZ3NDEKTSV4RRFFQ69G5FAW","messages":1200,"bodies":300,"files":files,
            "remainingMs":1000});
        assert_eq!(
            api::check_route_response("export-status", &status),
            valid,
            "{status}"
        );
    }
}

#[test]
fn only_the_asked_plugin_and_version_one_generation_later_is_an_answer() {
    const PLUGIN: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const VERSION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    const OTHER: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
    const LARGEST: u64 = 9_007_199_254_740_991;
    let form = |ids: [&str; 2], generation: Value| {
        let [plugin, version] = ids;
        json!({"registryId":plugin,"versionId":version,"registryGeneration":generation})
    };
    for (asked, ids, answered, valid) in [
        (4, [PLUGIN, VERSION], json!(5), true),
        (4, [PLUGIN, VERSION], json!(5.0), true),
        (1, [PLUGIN, VERSION], json!(2), true),
        (LARGEST - 1, [PLUGIN, VERSION], json!(LARGEST), true),
        (0, [PLUGIN, VERSION], json!(1), false),
        (LARGEST, [PLUGIN, VERSION], json!(LARGEST + 1), false),
        (4, [PLUGIN, VERSION], json!(4), false),
        (4, [PLUGIN, VERSION], json!(6), false),
        (4, [PLUGIN, VERSION], json!(5.5), false),
        (4, [PLUGIN, VERSION], json!("5"), false),
        (4, [OTHER, VERSION], json!(5), false),
        (4, [PLUGIN, OTHER], json!(5), false),
        (4, [VERSION, PLUGIN], json!(5), false),
        (4, [PLUGIN, PLUGIN], json!(5), false),
    ] {
        let request = form([PLUGIN, VERSION], json!(asked));
        let answer = form(ids, answered);
        assert_eq!(
            plugins::check_plugin_disabled(&answer, &request),
            valid,
            "{answer} for {request}"
        );
    }
}
