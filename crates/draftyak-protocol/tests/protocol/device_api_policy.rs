use draftyak_protocol::{device_api as api, hash::jcs_sha256};
use serde_json::{Value, json};

const PIN: &str = "security.pin-change";
const LOOSEN: &str = "policy.routing-loosen";
const AUTO_DRAFT: &str = "policy.auto-draft-enable";
const ACCOUNT: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RD";
const INSTANCE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RM";
const OTHER_ID: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RF";
const DESTINATIONS: [&str; 8] = [
    "local",
    "local-network",
    "cloud-no-train",
    "cloud",
    "cloud-consumer-plan",
    "mcp-client",
    "cloud-tool",
    "Local",
];
const PROFILES: [&str; 4] = [
    "messages-api-v1",
    "responses-api-v1",
    "chat-completions-v1",
    "responses-plan-v1",
];

fn asks(request: Value) -> bool {
    api::check_schema("OperationRequest", &request)
}
// The subject passes in its own schema and in a review alike.
fn reviewed(kind: &str, subject: &Value) -> bool {
    let schema = match kind {
        PIN => "AdminPinChangeSubject",
        LOOSEN => "AdminRoutingLoosenSubject",
        _ => "AdminAutoDraftEnableSubject",
    };
    let review = json!({"id":"01JAZ3W3B6Q8M2V0G5T9K4X7RJ","kind":kind,
        "digest":jcs_sha256(subject).unwrap(),"subject":subject,
        "expiresAt":1_760_806_920_000_u64,"remainingMs":120000});
    let valid = api::check_schema(schema, subject);
    assert_eq!(api::check_schema("OperationReview", &review), valid);
    valid
}
fn with(value: &Value, member: &str, change: Value) -> Value {
    let mut changed = value.clone();
    changed[member] = change;
    changed
}
fn account(channel: &str) -> Value {
    let mut subject = json!({"channel":channel,"account":ACCOUNT,"alias":"mail-1","createdAt":0,
        "instance":INSTANCE,"providerName":"Drafting assistant","profile":"messages-api-v1",
        "endpoint":"https://api.example.test/v1/messages","destination":"cloud-no-train",
        "disclosureVersion":1});
    if channel == "email" {
        subject["address"] = json!("owner@example.test");
    } else {
        subject["teamId"] = Value::Null;
        subject["selfUserId"] = json!("U0123ABCD");
    }
    subject
}
fn loosen(channel: &str) -> Value {
    let mut subject = account(channel);
    subject["training"] = json!("no-train");
    subject["acknowledgements"] = if channel == "chat" {
        json!(["training-off", "provider-named"])
    } else {
        json!([])
    };
    subject
}

#[test]
fn a_pin_change_names_whose_pin_and_the_version_it_replaces_and_no_pin() {
    let subject = json!({"scope":"pin","ownerUserId":OTHER_ID,"pinVersion":1});
    for version in [1_u64, 2, 9_007_199_254_740_990] {
        assert!(reviewed(PIN, &with(&subject, "pinVersion", json!(version))));
    }
    assert!(reviewed(PIN, &with(&subject, "pinVersion", json!(3.0))));
    for refused in [
        json!(0),
        json!(-1),
        json!(1.5),
        json!(9_007_199_254_740_991_u64),
        json!(9_007_199_254_740_992_u64),
        json!("1"),
        Value::Null,
    ] {
        assert!(!reviewed(PIN, &with(&subject, "pinVersion", refused)));
    }
    for member in ["pin", "newPin", "secret", "pinSha256", "length"] {
        assert!(!reviewed(PIN, &with(&subject, member, json!("246810"))));
    }
    assert!(asks(json!({"kind":PIN,"ids":[]})));
    for request in [
        json!({"kind":PIN,"ids":[OTHER_ID]}),
        json!({"kind":PIN}),
        json!({"kind":PIN,"ids":[],"pin":"246810"}),
        json!({"kind":PIN,"ids":[],"newPin":"246810"}),
        json!({"kind":PIN,"ids":["246810"]}),
    ] {
        assert!(!asks(request.clone()), "{request}");
    }
}

#[test]
fn a_policy_request_names_one_account_and_one_instance_and_no_wanted_value() {
    for kind in [LOOSEN, AUTO_DRAFT] {
        let request = json!({"kind":kind,"ids":[ACCOUNT, INSTANCE]});
        assert!(asks(request.clone()));
        for ids in [
            json!([]),
            json!([ACCOUNT]),
            json!([ACCOUNT, INSTANCE, OTHER_ID]),
            json!([ACCOUNT, ACCOUNT]),
            json!([ACCOUNT, INSTANCE.to_lowercase()]),
        ] {
            assert!(!asks(with(&request, "ids", ids.clone())), "{kind} {ids}");
        }
        for member in ["destination", "endpoint", "training", "pin"] {
            assert!(!asks(with(&request, member, json!("no-train"))), "{member}");
        }
    }
}

#[test]
fn a_consent_holds_exactly_what_its_account_and_destination_need() {
    let lists = [
        json!([]),
        json!(["training-off"]),
        json!(["provider-named"]),
        json!(["training-off", "provider-named"]),
        json!(["provider-named", "training-off"]),
        json!(["training-off", "training-off"]),
        json!(["training-off", "provider-named", "provider-named"]),
        json!("training-off"),
        Value::Null,
    ];
    let mut taken = 0;
    for channel in ["email", "chat"] {
        for destination in DESTINATIONS {
            for scheme in ["http", "https"] {
                for (at, list) in lists.iter().enumerate() {
                    let mut subject = with(&loosen(channel), "destination", json!(destination));
                    subject["endpoint"] = json!(format!("{scheme}://api.example.test/v1"));
                    subject["acknowledgements"] = list.clone();
                    let needed = match (destination, channel) {
                        ("cloud-consumer-plan", "email") => Some(1),
                        ("local-network" | "cloud-no-train" | "cloud", "email") => Some(0),
                        (
                            "local-network" | "cloud-no-train" | "cloud" | "cloud-consumer-plan",
                            _,
                        ) => Some(3),
                        _ => None,
                    };
                    let valid =
                        needed == Some(at) && (scheme == "https" || destination == "local-network");
                    assert_eq!(
                        reviewed(LOOSEN, &subject),
                        valid,
                        "{channel} {destination} {scheme} {list}"
                    );
                    taken += u32::from(valid);
                }
            }
        }
        for training in [json!("may-train"), json!(true), Value::Null] {
            assert!(!reviewed(
                LOOSEN,
                &with(&loosen(channel), "training", training)
            ));
        }
    }
    assert_eq!(taken, 10);
}

#[test]
fn drafting_by_itself_goes_only_to_loopback_or_a_cloud_that_does_not_train() {
    let mut taken = 0;
    for channel in ["email", "chat"] {
        for destination in DESTINATIONS {
            for scheme in ["http", "https"] {
                let mut subject = with(&account(channel), "destination", json!(destination));
                subject["endpoint"] = json!(format!("{scheme}://api.example.test/v1"));
                let valid = destination == "local"
                    || (destination == "cloud-no-train" && scheme == "https");
                assert_eq!(
                    reviewed(AUTO_DRAFT, &subject),
                    valid,
                    "{destination} {scheme}"
                );
                taken += u32::from(valid);
            }
        }
        let subject = account(channel);
        assert!(!reviewed(
            AUTO_DRAFT,
            &with(&subject, "acknowledgements", json!([]))
        ));
        assert!(!reviewed(
            AUTO_DRAFT,
            &with(&subject, "training", json!("no-train"))
        ));
        assert!(!reviewed(LOOSEN, &subject));
        assert!(!reviewed(AUTO_DRAFT, &loosen(channel)));
    }
    assert_eq!(taken, 6);
}

#[test]
fn a_consent_takes_a_provider_the_owner_signs_in_to_only_as_a_consumer_plan() {
    for channel in ["email", "chat"] {
        for destination in [
            "local-network",
            "cloud-no-train",
            "cloud",
            "cloud-consumer-plan",
        ] {
            let mut subject = with(&loosen(channel), "destination", json!(destination));
            if channel == "email" && destination == "cloud-consumer-plan" {
                subject["acknowledgements"] = json!(["training-off"]);
            }
            for profile in PROFILES {
                assert_eq!(
                    reviewed(LOOSEN, &with(&subject, "profile", json!(profile))),
                    profile != "responses-plan-v1" || destination == "cloud-consumer-plan",
                    "{channel} {destination} {profile}"
                );
            }
        }
    }
}

#[test]
fn drafting_by_itself_never_uses_a_provider_the_owner_signs_in_to() {
    for channel in ["email", "chat"] {
        for profile in PROFILES {
            for destination in ["local", "cloud-no-train"] {
                let subject = with(&account(channel), "destination", json!(destination));
                assert_eq!(
                    reviewed(AUTO_DRAFT, &with(&subject, "profile", json!(profile))),
                    profile != "responses-plan-v1",
                    "{channel} {destination} {profile}"
                );
            }
        }
    }
}

#[test]
fn policy_subjects_are_closed_and_bind_every_member() {
    for (kind, channel) in [
        (LOOSEN, "email"),
        (LOOSEN, "chat"),
        (AUTO_DRAFT, "email"),
        (AUTO_DRAFT, "chat"),
    ] {
        let subject = if kind == LOOSEN {
            loosen(channel)
        } else {
            account(channel)
        };
        assert!(reviewed(kind, &subject));
        for member in subject.as_object().unwrap().keys() {
            let mut missing = subject.clone();
            missing.as_object_mut().unwrap().remove(member);
            assert!(!reviewed(kind, &missing), "{kind}: missing {member}");
            for wrong in [Value::Null, json!([subject[member]]), json!({})] {
                if subject[member] != wrong {
                    let changed = with(&subject, member, wrong.clone());
                    assert!(!reviewed(kind, &changed), "{kind}: {member} = {wrong}");
                }
            }
        }
        for member in ["pin", "secret", "apiKey", "token", "model", "ownerUserId"] {
            let extra = with(&subject, member, json!("DYTEST-key"));
            assert!(!reviewed(kind, &extra), "{kind}: extra {member}");
        }
        assert!(!reviewed(kind, &json!([subject.clone()])));
        // An account in the other kind's form.
        let mut mixed = subject.clone();
        mixed["channel"] = json!(if channel == "email" { "chat" } else { "email" });
        assert!(!reviewed(kind, &mixed));
        for (member, value) in [
            ("account", json!(OTHER_ID)),
            ("alias", json!("mail-2")),
            ("createdAt", json!(1)),
            ("instance", json!(OTHER_ID)),
            ("providerName", json!("Writing assistant")),
            ("profile", json!("responses-api-v1")),
            ("endpoint", json!("https://api.example.test/v2")),
            ("disclosureVersion", json!(2)),
        ] {
            let changed = with(&subject, member, value);
            assert!(reviewed(kind, &changed), "{kind}: {member}");
            assert_ne!(
                jcs_sha256(&changed).unwrap(),
                jcs_sha256(&subject).unwrap(),
                "{kind}: {member}"
            );
        }
        for (member, value) in [
            ("instance", json!(ACCOUNT)),
            ("alias", json!("Mail-1")),
            ("providerName", json!("Pro\u{200b}vider")),
            ("providerName", json!("x".repeat(65))),
            ("profile", json!("messages-api-v2")),
            ("disclosureVersion", json!(0)),
            ("disclosureVersion", json!(1.5)),
            ("disclosureVersion", json!(9_007_199_254_740_992_u64)),
        ] {
            let changed = with(&subject, member, value.clone());
            assert!(!reviewed(kind, &changed), "{kind}: {member} = {value}");
        }
        assert!(reviewed(
            kind,
            &with(&subject, "disclosureVersion", json!(2.0))
        ));
    }
}

fn takes_endpoint(endpoint: &str) -> bool {
    let mut subject = with(&loosen("email"), "destination", json!("local-network"));
    subject["endpoint"] = json!(endpoint);
    let valid = reviewed(LOOSEN, &subject);
    let mut subject = with(&account("email"), "destination", json!("local"));
    subject["endpoint"] = json!(endpoint);
    assert_eq!(reviewed(AUTO_DRAFT, &subject), valid, "{endpoint}");
    valid
}

#[test]
fn an_endpoint_takes_exactly_the_listed_characters_and_ports() {
    let characters = (0..0x180_u32)
        .chain([0x2024, 0x2028, 0x3002, 0xfeff, 0xff0f, 0x1f511])
        .filter_map(char::from_u32);
    let (mut hosts, mut paths) = (0, 0);
    for character in characters {
        let host = character.is_ascii_lowercase() || character.is_ascii_digit();
        let host = host || "-.".contains(character);
        // A slash ends the host, so what follows it is read as the path.
        assert_eq!(
            takes_endpoint(&format!("https://a{character}b.test/v1")),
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
    for (scheme, standard) in [("http", 80), ("https", 443)] {
        for port in [0, 1, 79, 80, 81, 442, 443, 444, 8443, 65_535, 65_536] {
            assert_eq!(
                takes_endpoint(&format!("{scheme}://api.example.test:{port}/v1")),
                (1..=65_535).contains(&port) && port != standard,
                "{scheme} {port}"
            );
        }
    }
}
