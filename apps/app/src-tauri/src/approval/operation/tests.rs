use draftyak_protocol::{
    device_api::admin::ADMIN_REVIEW_KINDS,
    hash::jcs_sha256,
    statements::{admin::ADMIN_KINDS, pair_confirm::DeviceCapability},
};
use draftyak_transport::statements::RETAINED_ADMIN_KINDS;
use serde_json::{Value, json};

use super::{Asked, Kind, Operation, Refusal, wanted::Wanted};
use crate::approval::{panel::Block, time::Clock};

pub(crate) const ACCOUNT: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RD";
pub(crate) const OWNER: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RF";
pub(crate) const CANDIDATE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RM";
const OPERATION: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
const SIGNING_KEY: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaxfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpZP40Li_hp_m47n60p8D54WK84zV2sxXs7LtkBoN79R9Q";
const EVERY_RIGHT: [&str; 5] = ["read", "draft", "organize", "approve", "admin"];
/// Kinds that have a record in the contract and no layout here.
const WITHOUT_LAYOUT: [&str; 3] = [
    "security.key-rotate",
    "ai.credential-connect",
    "ai.credential-disconnect",
];

/// A record of each kind, as the hub would write it.
pub(crate) fn subject(kind: Kind) -> Value {
    let hash = |digit: &str| digit.repeat(64);
    match kind {
        Kind::PairConfirm => json!({
            "candidate": CANDIDATE, "name": "Test device", "role": "device",
            "transportSpkiSha256": hash("b"), "signingKey": SIGNING_KEY,
            "preset": "desktop", "capabilities": EVERY_RIGHT, "sas": "004917",
        }),
        Kind::AccountConnect => json!({
            "v": 1, "channel": "email", "account": ACCOUNT, "ownerUserId": OWNER,
            "alias": "gmail-1", "mode": "read_only", "historyLimitDays": 30,
            "disclosureVersion": 7, "pluginInstanceId": CANDIDATE,
            "address": "owner@example.test",
        }),
        Kind::AccountDisconnect | Kind::AccountModeFull => json!({
            "channel": "email", "account": ACCOUNT, "alias": "gmail-1",
            "address": "owner@example.test", "createdAt": 1_792_342_800_000_u64,
        }),
        Kind::RoutingLoosen => json!({
            "channel": "chat", "account": ACCOUNT, "alias": "slack-1", "teamId": "T0TEST",
            "selfUserId": "U0TEST", "createdAt": 1_792_342_800_000_u64, "instance": CANDIDATE,
            "providerName": "Test provider", "profile": "messages-api-v1",
            "endpoint": "https://api.example.test/v1/messages", "destination": "cloud",
            "disclosureVersion": 1, "training": "no-train",
            "acknowledgements": ["training-off", "provider-named"],
        }),
        Kind::AutoDraftEnable => json!({
            "channel": "email", "account": ACCOUNT, "alias": "gmail-1",
            "address": "owner@example.test", "createdAt": 1_792_342_800_000_u64,
            "instance": CANDIDATE, "providerName": "Test provider",
            "profile": "chat-completions-v1", "endpoint": "http://127.0.0.1:11434/v1/chat",
            "destination": "local", "disclosureVersion": 1,
        }),
        Kind::BindAddressAdd => json!({
            "current": ["192.168.1.20:7443", "[fd00::20]:7443"], "address": "192.168.1.20:7444",
        }),
        Kind::AdvertisedAddressesSet => json!({
            "current": ["192.168.1.20:7443"],
            "addresses": ["hub.example.test:7443", "[fd00::20]:7443", "192.168.1.20:7443"],
        }),
        Kind::DeviceCapabilities => json!({
            "device": CANDIDATE, "name": "Test device", "transportSpkiSha256": hash("b"),
            "signingKey": SIGNING_KEY, "pairedAt": 1_792_342_800_000_u64,
            "current": ["read"], "capabilities": ["read", "draft"],
        }),
        Kind::DataExport => json!({
            "scope": "export", "channel": "email", "account": ACCOUNT, "alias": "gmail-1",
            "address": "owner@example.test", "recipient": format!("age1{}", "q".repeat(58)),
        }),
        Kind::DataBackup => json!({"scope": "backup"}),
        Kind::PinChange => json!({"scope": "pin", "ownerUserId": OWNER, "pinVersion": 3}),
        Kind::ToolSecretSet => json!({
            "v": 1, "intent": "set", "instanceId": CANDIDATE, "configurationRevision": 4,
            "pluginId": "ai-messages", "providerName": "My provider",
            "endpoint": "https://api.example.test/v1/messages", "profile": "messages-api-v1",
        }),
        Kind::PluginInstall | Kind::PluginUpgrade => {
            let upgrade = kind == Kind::PluginUpgrade;
            json!({
                "v": 1, "intent": if upgrade { "upgrade" } else { "install" },
                "registryId": ACCOUNT, "pluginId": "channel-gmail", "ownerUserId": OWNER,
                "epoch": 3,
                "from": if upgrade {
                    json!({"versionId": OWNER, "version": "1.0.0", "registryGeneration": 1,
                        "state": "staged"})
                } else {
                    Value::Null
                },
                "to": {
                    "versionId": CANDIDATE, "version": "1.1.0",
                    "registryGeneration": if upgrade { 2 } else { 1 }, "appVersion": "2.0.0",
                    "inventoryDigest": hash("1"), "manifestDigest": hash("2"),
                    "egressDigest": hash("3"), "sendDigest": hash("4"),
                    "surfaceDigest": hash("5"),
                },
            })
        }
    }
}

/// The value in the record above, for the kinds that need one from the owner.
fn wanted(kind: Kind) -> Option<Wanted> {
    let subject = subject(kind);
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let list = |member: &str| subject[member].as_array().unwrap().iter();
    Some(match kind {
        Kind::BindAddressAdd => Wanted::Address(text(&subject["address"])),
        Kind::AdvertisedAddressesSet => Wanted::Addresses(list("addresses").map(text).collect()),
        Kind::DeviceCapabilities => {
            let rights = serde_json::from_value(subject["capabilities"].clone());
            Wanted::Rights(rights.unwrap())
        }
        Kind::DataExport => Wanted::Recipient(text(&subject["recipient"])),
        _ => return None,
    })
}

/// Everything about the record above that a caller may name.
pub(crate) fn named(kind: Kind) -> Asked {
    let subject = subject(kind);
    let id = |value: &Value| value.as_str().unwrap().to_owned();
    let ids = match kind {
        Kind::PairConfirm => vec![id(&subject["candidate"])],
        Kind::RoutingLoosen | Kind::AutoDraftEnable => {
            vec![id(&subject["account"]), id(&subject["instance"])]
        }
        Kind::DeviceCapabilities => vec![id(&subject["device"])],
        Kind::BindAddressAdd
        | Kind::AdvertisedAddressesSet
        | Kind::DataBackup
        | Kind::PinChange => Vec::new(),
        Kind::PluginInstall | Kind::PluginUpgrade => {
            vec![id(&subject["registryId"]), id(&subject["to"]["versionId"])]
        }
        Kind::ToolSecretSet => vec![id(&subject["instanceId"])],
        _ => vec![id(&subject["account"])],
    };
    let preset = (kind == Kind::PairConfirm).then_some("desktop");
    Asked::new(kind.name(), &ids, preset).unwrap()
}

pub(crate) fn asked(kind: Kind) -> Asked {
    match wanted(kind) {
        Some(wanted) => named(kind).with(wanted).unwrap(),
        None => named(kind),
    }
}

fn review(kind: Kind, subject: &Value) -> Value {
    json!({
        "id": OPERATION, "kind": kind.name(), "digest": jcs_sha256(subject).unwrap(),
        "subject": subject, "expiresAt": 1_792_342_920_000_u64, "remainingMs": 90_000,
    })
}

fn read(asked: &Asked, review: &Value) -> Result<Operation, Refusal> {
    Operation::read(asked, OPERATION, review.to_string().as_bytes())
}

/// The form's words, without its structure.
fn shown(blocks: &[Block]) -> String {
    serde_json::to_string(blocks).unwrap()
}

fn clock() -> Clock {
    Clock::new(1_792_342_800_000, Some("America/Chicago"))
}

fn layout(kind: Kind, subject: &Value) -> Vec<Block> {
    read(&asked(kind), &review(kind, subject))
        .unwrap()
        .blocks(&clock())
}

/// The layout alone, for a record that the contract doesn't know yet.
fn laid_out(kind: Kind, subject: &Value) -> Option<Vec<Block>> {
    let review = review(kind, subject);
    Operation { kind, review }.layout(&clock())
}

fn facts(blocks: &[Block]) -> Value {
    let facts = blocks
        .iter()
        .find(|block| matches!(block, Block::Facts { .. }));
    serde_json::to_value(facts.unwrap()).unwrap()["facts"].clone()
}

fn fact<'a>(facts: &'a Value, label: &str) -> &'a Value {
    let found: Vec<&Value> = facts
        .as_array()
        .unwrap()
        .iter()
        .filter(|fact| fact["label"] == label)
        .collect();
    assert_eq!(found.len(), 1, "{label} in {facts}");
    found[0]
}

#[test]
fn only_reviewed_kinds_can_be_asked_for() {
    let named: Vec<&str> = Kind::ALL.iter().map(|kind| kind.name()).collect();
    for kind in ADMIN_REVIEW_KINDS {
        let shown = named.contains(kind);
        assert_ne!(shown, WITHOUT_LAYOUT.contains(kind), "{kind}");
    }
    assert_eq!(
        named.len() + WITHOUT_LAYOUT.len(),
        ADMIN_REVIEW_KINDS.len() + 1
    );
    let others = [
        "agent-session",
        "login",
        "consent",
        "admin.v1",
        "pair-confirm.v1",
        "",
        "x",
    ];
    for kind in ADMIN_KINDS.iter().copied().chain(others) {
        let ids = [ACCOUNT.to_owned()];
        if !named.contains(&kind) {
            assert_eq!(Asked::new(kind, &ids, None), Err(Refusal::Kind), "{kind}");
            assert_eq!(Asked::new(kind, &[], None), Err(Refusal::Kind), "{kind}");
        }
    }
}

#[test]
fn only_a_kind_that_the_keys_sign_and_the_window_shows_in_full_can_be_confirmed() {
    for kind in Kind::ALL {
        let signs = kind == Kind::PairConfirm || RETAINED_ADMIN_KINDS.contains(&kind.name());
        assert_eq!(kind.confirmable(), signs, "{kind:?}");
    }
}

#[test]
fn a_request_takes_exactly_the_ids_and_the_preset_of_its_kind() {
    for kind in Kind::ALL {
        let request = asked(kind).request();
        assert_eq!(request["kind"], kind.name());
        let ids: Vec<String> = serde_json::from_value(request["ids"].clone()).unwrap();
        let preset = request["preset"].as_str();
        assert_eq!(preset.is_some(), kind == Kind::PairConfirm);
        let refused = |ids: &[String], preset: Option<&str>| {
            assert_eq!(
                Asked::new(kind.name(), ids, preset),
                Err(Refusal::Request),
                "{kind:?} {ids:?} {preset:?}"
            );
        };
        let mut more = ids.clone();
        more.push(OPERATION.to_owned());
        refused(&more, preset);
        if let Some((_, fewer)) = ids.split_first() {
            refused(fewer, preset);
            let mut other = ids.clone();
            for bad in [
                "",
                "not-an-id",
                "01jaz3w3b6q8m2v0g5t9k4x7rd",
                "../../v1/status",
            ] {
                other[0] = bad.to_owned();
                refused(&other, preset);
            }
        }
        match preset {
            Some(_) => {
                refused(&ids, None);
                refused(&ids, Some("Desktop"));
                refused(&ids, Some("owner"));
            }
            None => refused(&ids, Some("desktop")),
        }
    }
    let twice = [ACCOUNT.to_owned(), ACCOUNT.to_owned()];
    for kind in [
        "plugin.install",
        "policy.routing-loosen",
        "policy.auto-draft-enable",
    ] {
        assert_eq!(Asked::new(kind, &twice, None), Err(Refusal::Request));
    }
}

#[test]
fn a_value_comes_only_from_native_code_and_the_record_repeats_it() {
    let every: Vec<Wanted> = Kind::ALL.into_iter().filter_map(wanted).collect();
    for kind in Kind::ALL {
        let named = named(kind);
        assert_eq!(named.lacks_value(), wanted(kind).is_some(), "{kind:?}");
        assert!(!asked(kind).lacks_value());
        for value in &every {
            let taken = named.clone().with(value.clone());
            let own = wanted(kind).as_ref() == Some(value);
            assert_eq!(taken.is_ok(), own, "{kind:?} {value:?}");
        }
    }

    for (kind, member, value) in [
        (Kind::BindAddressAdd, "address", json!("192.168.1.21:7444")),
        (
            Kind::AdvertisedAddressesSet,
            "addresses",
            json!(["192.168.1.20:7443", "hub.example.test:7443"]),
        ),
        (
            Kind::DeviceCapabilities,
            "capabilities",
            json!(["read", "organize"]),
        ),
        (
            Kind::DataExport,
            "recipient",
            json!(format!("age1{}", "p".repeat(58))),
        ),
    ] {
        let mut other = subject(kind);
        other[member] = value;
        assert_eq!(
            read(&asked(kind), &review(kind, &other)).unwrap_err(),
            Refusal::Mismatch,
            "{kind:?}"
        );
    }
    let kind = Kind::DeviceCapabilities;
    for rights in [
        vec![],
        vec![DeviceCapability::Draft, DeviceCapability::Read],
    ] {
        assert_eq!(
            named(kind).with(Wanted::Rights(rights)),
            Err(Refusal::Request)
        );
    }
}

#[test]
fn a_record_has_to_be_the_one_that_was_asked_for() {
    for kind in Kind::ALL {
        let good = review(kind, &subject(kind));
        let operation = read(&asked(kind), &good).unwrap();
        assert_eq!((operation.kind(), operation.id()), (kind, OPERATION));
        assert_eq!(operation.remaining().as_millis(), 90_000);

        let mut other = good.clone();
        other["id"] = json!(CANDIDATE);
        assert_eq!(read(&asked(kind), &other).unwrap_err(), Refusal::Mismatch);
        let mut wrong_digest = good.clone();
        wrong_digest["digest"] = json!("0".repeat(64));
        assert_eq!(
            read(&asked(kind), &wrong_digest).unwrap_err(),
            Refusal::Digest
        );
        for broken in [
            json!({"kind": "agent-session"}),
            json!({"kind": "access.token-mint"}),
            json!({"remainingMs": 120_001}),
            json!({"more": true}),
        ] {
            let mut bad = good.clone();
            for (member, value) in broken.as_object().unwrap() {
                bad[member] = value.clone();
            }
            assert_eq!(read(&asked(kind), &bad).unwrap_err(), Refusal::Invalid);
        }
        let twice = good
            .to_string()
            .replacen('{', &format!("{{\"id\":\"{OPERATION}\","), 1);
        assert_eq!(
            Operation::read(&asked(kind), OPERATION, twice.as_bytes()).unwrap_err(),
            Refusal::Invalid
        );
    }
}

#[test]
fn a_record_about_another_item_or_preset_is_refused() {
    let other = "01JAZ3W3B6Q8M2V0G5T9K4X7RQ";
    for (kind, member) in [
        (Kind::PairConfirm, "candidate"),
        (Kind::AccountConnect, "account"),
        (Kind::AccountDisconnect, "account"),
        (Kind::AccountModeFull, "account"),
        (Kind::RoutingLoosen, "account"),
        (Kind::RoutingLoosen, "instance"),
        (Kind::AutoDraftEnable, "account"),
        (Kind::AutoDraftEnable, "instance"),
        (Kind::DeviceCapabilities, "device"),
        (Kind::DataExport, "account"),
        (Kind::PluginInstall, "registryId"),
    ] {
        let mut changed = subject(kind);
        changed[member] = json!(other);
        assert_eq!(
            read(&asked(kind), &review(kind, &changed)).unwrap_err(),
            Refusal::Mismatch,
            "{kind:?}"
        );
    }
    let mut version = subject(Kind::PluginInstall);
    version["to"]["versionId"] = json!(other);
    let fewer = json!(["read", "draft", "organize"]);
    let mut preset = subject(Kind::PairConfirm);
    preset["preset"] = json!("mobile");
    preset["capabilities"] = fewer;
    for (kind, changed) in [(Kind::PluginInstall, version), (Kind::PairConfirm, preset)] {
        assert_eq!(
            read(&asked(kind), &review(kind, &changed)).unwrap_err(),
            Refusal::Mismatch
        );
    }
    // Two kinds share one form of record, so the kind itself has to be compared.
    let full = review(Kind::AccountModeFull, &subject(Kind::AccountModeFull));
    assert_eq!(
        read(&asked(Kind::AccountDisconnect), &full).unwrap_err(),
        Refusal::Mismatch
    );
}

#[test]
fn a_change_of_any_member_makes_it_another_operation() {
    for kind in Kind::ALL {
        let first = read(&asked(kind), &review(kind, &subject(kind))).unwrap();
        let mut later = review(kind, &subject(kind));
        later["remainingMs"] = json!(1);
        assert!(first.is(&read(&asked(kind), &later).unwrap()));
        later["expiresAt"] = json!(1_792_342_920_001_u64);
        let later = read(&asked(kind), &later).unwrap();
        assert!(!first.is(&later));
        assert!(first.asks_the_same_as(&later));
    }
    let kind = Kind::PairConfirm;
    let first = read(&asked(kind), &review(kind, &subject(kind))).unwrap();
    for (member, value) in [("name", "Other device"), ("sas", "004918")] {
        let mut changed = subject(kind);
        changed[member] = json!(value);
        let changed = read(&asked(kind), &review(kind, &changed)).unwrap();
        assert!(!first.is(&changed) && !first.asks_the_same_as(&changed));
    }
}

#[test]
fn a_device_never_asks_for_more_than_it_has() {
    use DeviceCapability::{Admin, Approve, Draft, Organize, Read};
    let all = [Read, Draft, Organize, Approve, Admin];
    let pair = asked(Kind::PairConfirm);
    let disconnect = asked(Kind::AccountDisconnect);
    assert_eq!(pair.check_device(true, &all), Ok(()));
    assert_eq!(disconnect.check_device(true, &all), Ok(()));
    assert_eq!(pair.check_device(false, &all), Err(Refusal::Unconfirmed));
    for held in [&all[..4], &all[..3], &[]] {
        assert_eq!(pair.check_device(true, held), Err(Refusal::Capability));
        assert_eq!(
            disconnect.check_device(true, held),
            Err(Refusal::Capability)
        );
    }

    let kind = Kind::DeviceCapabilities;
    let grant = read(&asked(kind), &review(kind, &subject(kind))).unwrap();
    assert_eq!(grant.check_grant(OWNER, &all), Ok(()));
    assert_eq!(
        grant.check_grant(CANDIDATE, &all),
        Err(Refusal::Capability),
        "its own rights"
    );
    assert_eq!(
        grant.check_grant(OWNER, &[Read, Admin]),
        Err(Refusal::Capability),
        "a right that it doesn't hold"
    );
    let own = read(
        &pair,
        &review(Kind::PairConfirm, &subject(Kind::PairConfirm)),
    )
    .unwrap();
    assert_eq!(own.check_grant(CANDIDATE, &all), Err(Refusal::Capability));
}

#[test]
fn the_digits_stand_alone_and_no_name_passes_for_them() {
    let mut hostile = subject(Kind::PairConfirm);
    hostile["name"] = json!("998 877");
    let blocks = layout(Kind::PairConfirm, &hostile);
    let codes: Vec<&Vec<String>> = blocks
        .iter()
        .filter_map(|block| match block {
            Block::Code { groups, .. } => Some(groups),
            _ => None,
        })
        .collect();
    assert_eq!(codes, [&vec!["004".to_owned(), "917".to_owned()]]);
    let facts = facts(&blocks);
    let name = fact(&facts, "Name");
    assert_eq!(name["value"], json!(["998 877"]));
    assert_eq!(
        name["note"],
        "The device chose this name. It proves nothing."
    );
    assert_eq!(shown(&blocks).matches("998 877").count(), 1);
    let connection = &fact(&facts, "Fingerprint of its connection key")["value"][0];
    assert_eq!(connection, &json!(["bbbb"; 16].join(" ")));
    let approval = fact(&facts, "Fingerprint of its approval key")["value"][0]
        .as_str()
        .unwrap();
    assert_eq!(approval.split(' ').count(), 16);
    assert_ne!(approval, connection.as_str().unwrap());
    assert_eq!(fact(&facts, "Confirmed as")["value"], json!(["A computer"]));
    assert_eq!(
        fact(&facts, "It may then")["value"],
        json!([
            "read mail and messages, write drafts, sort and archive, approve sending and new \
             devices, change accounts, devices and settings"
        ])
    );
}

#[test]
fn a_new_account_says_what_is_read_and_sent() {
    let mut connect = subject(Kind::AccountConnect);
    for (mode, days, effect, allowed, past) in [
        (
            "read_only",
            30,
            "Nothing can be sent from it.",
            "Read only",
            "The last 30 days",
        ),
        (
            "full",
            1,
            "messages can be sent from it.",
            "Read and send",
            "The last day",
        ),
    ] {
        connect["mode"] = json!(mode);
        connect["historyLimitDays"] = json!(days);
        let blocks = layout(Kind::AccountConnect, &connect);
        assert!(shown(&blocks).contains(effect), "{mode}");
        let facts = facts(&blocks);
        assert_eq!(fact(&facts, "Mode")["value"], json!([allowed]));
        assert_eq!(fact(&facts, "Past messages")["value"], json!([past]));
    }
}

#[test]
fn disconnecting_an_account_says_all_that_it_ends() {
    let kind = Kind::AccountDisconnect;
    let blocks = serde_json::to_value(layout(kind, &subject(kind))).unwrap();
    assert_eq!(
        blocks[0]["text"],
        "DraftYak stops reading this account and can't send from it any more."
    );
    let last = blocks.as_array().unwrap().last().unwrap();
    assert_eq!(
        last,
        &json!({
            "kind": "notice",
            "tone": "warning",
            "text": "The hub also deletes everything it stored from this account, your drafts \
                     included, cancels its messages that still wait to be sent and gives up its \
                     access. This can't be undone. The account itself keeps its messages.",
        })
    );
    assert_eq!(
        kind.accepted(),
        "The hub accepted this. It cancels the account's waiting messages, deletes what it stored \
         from it and gives up its access."
    );
}

/// Every fact with this label, in order.
fn listed(facts: &Value, label: &str) -> Vec<Value> {
    let facts = facts.as_array().unwrap().iter();
    facts
        .filter(|fact| fact["label"] == label)
        .map(|fact| fact["value"][0].clone())
        .collect()
}

/// The names of the boxes that have to be ticked, in order.
fn statements(blocks: &[Block]) -> Vec<&'static str> {
    let required = blocks.iter().filter_map(|block| match block {
        Block::Check {
            name, required, on, ..
        } => (*required && !*on).then_some(*name),
        _ => None,
    });
    required.collect()
}

#[test]
fn a_provider_is_named_with_what_it_gets_and_where_that_goes() {
    let kind = Kind::RoutingLoosen;
    let blocks = layout(kind, &subject(kind));
    let words = shown(&blocks);
    for part in [
        "The provider can read what it gets.",
        "gets the messages of that thread with their channel, authors and times",
        "Files aren't sent to it.",
        "What the provider got can't be taken back.",
    ] {
        assert!(words.contains(part), "{part}");
    }
    assert_eq!(statements(&blocks), ["training-off", "provider-named"]);
    let named = serde_json::to_value(blocks.last()).unwrap();
    assert_eq!(named["detail"], json!(["Test provider"]));
    let chat = facts(&blocks);
    assert_eq!(listed(&chat, "AI provider"), ["Test provider"]);
    assert_eq!(
        listed(&chat, "Sent to"),
        ["https://api.example.test/v1/messages"]
    );
    let training = fact(&chat, "Training on your content");
    assert_eq!(training["value"], json!(["None, as you said"]));
    assert_eq!(training["note"], "DraftYak can't check this.");

    let mut mail = subject(Kind::AutoDraftEnable);
    mail["training"] = json!("no-train");
    let open_way = "The way to this provider isn't encrypted.";
    for (destination, endpoint, place, needed, open) in [
        (
            "local-network",
            "http://192.168.1.20:8000/v1",
            "A computer in your own network",
            &[][..],
            true,
        ),
        (
            "local-network",
            "https://box.example.test/v1",
            "A computer in your own network",
            &[],
            false,
        ),
        (
            "cloud-no-train",
            "https://api.example.test/v1",
            "The provider's own address on the internet",
            &[],
            false,
        ),
        (
            "cloud",
            "https://api.example.test/v1",
            "An address on the internet that DraftYak doesn't know",
            &[],
            false,
        ),
        (
            "cloud-consumer-plan",
            "https://api.example.test/v1",
            "The provider's address on the internet, with your own plan there",
            &["training-off"],
            false,
        ),
    ] {
        mail["destination"] = json!(destination);
        mail["endpoint"] = json!(endpoint);
        mail["acknowledgements"] = json!(needed);
        let blocks = laid_out(kind, &mail).unwrap();
        assert_eq!(statements(&blocks), needed, "{destination}");
        assert_eq!(listed(&facts(&blocks), "Where that is"), [place]);
        assert_eq!(shown(&blocks).contains(open_way), open, "{endpoint}");
        let sent = "the messages of that conversation with their subjects and senders";
        assert!(shown(&blocks).contains(sent), "{destination}");
    }
}

#[test]
fn automatic_drafts_say_that_content_goes_by_itself_and_nothing_is_sent() {
    let kind = Kind::AutoDraftEnable;
    let mut record = subject(kind);
    let here = "The content goes only to a program on the hub's own computer.";
    let gone = "What the provider got can't be taken back.";
    for (destination, endpoint, said, unsaid) in [
        ("local", "http://127.0.0.1:11434/v1", here, gone),
        ("cloud-no-train", "https://api.example.test/v1", gone, here),
    ] {
        record["destination"] = json!(destination);
        record["endpoint"] = json!(endpoint);
        let blocks = layout(kind, &record);
        let words = shown(&blocks);
        for part in [
            "without you asking each time, and the content goes to this provider by itself",
            "this one takes its place",
            "No draft is sent without your approval.",
            "Attachments aren't sent to it.",
            "You can turn this off at any time",
            said,
        ] {
            assert!(words.contains(part), "{destination}: {part}");
        }
        assert!(!words.contains(unsaid), "{destination}");
        assert!(statements(&blocks).is_empty());
    }
}

#[test]
fn a_record_with_another_explanation_is_not_shown() {
    for kind in [Kind::RoutingLoosen, Kind::AutoDraftEnable] {
        let mut later = subject(kind);
        later["disclosureVersion"] = json!(2);
        let refused = read(&asked(kind), &review(kind, &later)).unwrap_err();
        assert_eq!(refused, Refusal::Layout);
        assert_eq!(refused.code(), "OPERATION_NOT_SHOWN");
    }
}

#[test]
fn a_new_address_says_who_can_reach_it() {
    let kind = Kind::BindAddressAdd;
    let (here, network, anywhere) = (
        "Only programs on the hub's own computer can use this address.",
        "This is an address of a private network, such as at home or in an office. Every device \
         in that network can try to connect here.",
        "devices anywhere may be able to try to connect here.",
    );
    for (address, tone, reach) in [
        ("127.0.0.1:7444", "info", here),
        ("[::1]:7444", "info", here),
        ("10.0.0.2:7444", "info", network),
        ("172.16.0.2:7444", "info", network),
        ("192.168.1.20:7444", "info", network),
        ("[fd00::20]:7444", "info", network),
        ("100.64.0.2:7444", "warning", anywhere),
        ("203.0.113.5:7444", "warning", anywhere),
        ("[2001:db8::5]:7444", "warning", anywhere),
    ] {
        let blocks = laid_out(kind, &json!({"current": [], "address": address})).unwrap();
        let notice = serde_json::to_value(blocks.last()).unwrap();
        assert_eq!(notice["tone"], tone, "{address}");
        assert!(
            notice["text"].as_str().unwrap().contains(reach),
            "{address}"
        );
        let facts = facts(&blocks);
        assert_eq!(listed(&facts, "New address"), [address]);
        assert_eq!(listed(&facts, "Added so far"), ["None"]);
    }
    let blocks = layout(kind, &subject(kind));
    let open = listed(&facts(&blocks), "Added so far");
    assert_eq!(open, ["192.168.1.20:7443", "[fd00::20]:7443"]);
    assert!(shown(&blocks).contains("from now on, until you remove it"));
}

#[test]
fn new_codes_name_their_addresses_in_order_or_say_what_none_means() {
    let kind = Kind::AdvertisedAddressesSet;
    let blocks = layout(kind, &subject(kind));
    let all = facts(&blocks);
    for (label, address) in [
        ("First", "hub.example.test:7443"),
        ("Second", "[fd00::20]:7443"),
        ("Third", "192.168.1.20:7443"),
        ("So far", "192.168.1.20:7443"),
    ] {
        assert_eq!(listed(&all, label), [address]);
        assert_eq!(fact(&all, label)["note"], Value::Null, "{address}");
    }
    assert!(shown(&blocks).contains("A device tries them in this order."));

    let addresses = json!([
        "localhost:7443",
        "[::1]:7443",
        "xn--80ak6aa92e.example:7443"
    ]);
    let record = json!({"current": [], "addresses": addresses});
    let blocks = laid_out(kind, &record).unwrap();
    let all = facts(&blocks);
    for label in ["First", "Second"] {
        let note = &fact(&all, label)["note"];
        assert_eq!(note, "Only on the hub's own computer", "{label}");
    }
    let note = fact(&all, "Third")["note"].as_str().unwrap();
    assert!(note.contains("International name"), "{note}");
    assert_ne!(listed(&all, "Its name as it displays"), [""; 0]);
    assert_eq!(listed(&all, "So far"), ["None"]);

    let record = json!({"current": ["192.168.1.20:7443"], "addresses": []});
    let blocks = laid_out(kind, &record).unwrap();
    assert_eq!(listed(&facts(&blocks), "From now on"), ["None"]);
    let notice = serde_json::to_value(blocks.last()).unwrap();
    assert_eq!(notice["tone"], "warning");
    assert!(shown(&blocks).contains("no other device can use the code"));
}

#[test]
fn a_name_that_leaves_the_codes_is_named_with_all_that_it_ends() {
    let kind = Kind::AdvertisedAddressesSet;
    let ends = json!({
        "kind": "notice",
        "tone": "warning",
        "text": "The hub stops answering to a name that leaves the list. Devices that use it can't \
                 connect any more, and this computer may be one of them. They have to be paired \
                 again with a new code, unless a device that still connects puts the name back. A \
                 code that was made before and names it first doesn't work either.",
    });
    let stays = json!({
        "kind": "notice",
        "tone": "info",
        "text": "Codes that were made before and devices that are already paired stay as they are.",
    });
    let (name, number, here) = (
        "hub.example.test:7443",
        "192.168.1.20:7443",
        "localhost:7443",
    );
    for (current, addresses, gone) in [
        (json!([name, number]), json!([number]), vec![name]),
        (json!([name, number]), json!([]), vec![name]),
        (json!([name]), json!(["hub.example.test:7444"]), vec![name]),
        (
            json!([here, number, name]),
            json!([number]),
            vec![here, name],
        ),
        (json!([name, number]), json!([name]), vec![]),
        (json!([number]), json!([]), vec![]),
        (json!([]), json!([name]), vec![]),
    ] {
        let record = json!({"current": current, "addresses": addresses});
        let blocks = laid_out(kind, &record).unwrap();
        assert_eq!(listed(&facts(&blocks), "Stops working"), gone, "{record}");
        let blocks = serde_json::to_value(blocks).unwrap();
        let said = [&ends, &stays].map(|notice| blocks.as_array().unwrap().contains(notice));
        assert_eq!(said, [!gone.is_empty(), gone.is_empty()], "{record}");
    }
}

#[test]
fn an_export_says_what_leaves_the_hub_and_who_can_read_it() {
    let kind = Kind::DataExport;
    let blocks = layout(kind, &subject(kind));
    let words = shown(&blocks);
    for part in [
        "into two encrypted files for this computer: the messages, and a list that describes every \
         message.",
        "Whoever has the secret key that belongs to this public key can read all of it",
        "a file that was exported can't be taken back",
        "Nothing changes in the mailbox or on the hub.",
    ] {
        assert!(words.contains(part), "{part}");
    }
    let facts = facts(&blocks);
    let key = ["age1", &["qqqq"; 14].join(" "), "qq"].join(" ");
    assert_eq!(listed(&facts, "Public key"), [key.as_str()]);
    assert_eq!(listed(&facts, "Address"), ["owner@example.test"]);

    let mut chat = json!({"channel": "chat", "teamId": "T0123ABCD", "selfUserId": "U0123ABCD"});
    for name in ["scope", "account", "alias", "recipient"] {
        chat[name] = subject(kind)[name].clone();
    }
    let blocks = layout(kind, &chat);
    let words = shown(&blocks);
    for part in [
        "every message that it stored from this account, with its text, into one encrypted file",
        "Whoever has the secret key that belongs to this public key can read all of it",
        "a file that was exported can't be taken back",
        "Nothing changes in the account or on the hub.",
    ] {
        assert!(words.contains(part), "{part}");
    }
    let facts = self::facts(&blocks);
    assert_eq!(listed(&facts, "Public key"), [key]);
    assert_eq!(listed(&facts, "Workspace"), ["T0123ABCD"]);
    assert_eq!(listed(&facts, "User"), ["U0123ABCD"]);
}

#[test]
fn every_member_of_a_record_is_on_the_screen() {
    fn leaves(value: &Value, found: &mut Vec<String>) {
        match value {
            Value::Object(map) => map.values().for_each(|value| leaves(value, found)),
            Value::Array(list) => list.iter().for_each(|value| leaves(value, found)),
            Value::String(text) => found.push(text.clone()),
            Value::Number(number) => found.push(number.to_string()),
            Value::Null | Value::Bool(_) => {}
        }
    }
    for kind in Kind::ALL {
        let subject = subject(kind);
        let text = shown(&layout(kind, &subject)).replace(' ', "");
        let mut members = Vec::new();
        leaves(&subject, &mut members);
        for member in members {
            // Said in words, or shown as a hash or a time.
            let said = match member.as_str() {
                "email" => "Email".to_owned(),
                "chat" => "Chat".to_owned(),
                "cloud" => "addressontheinternetthatDraftYakdoesn'tknow".to_owned(),
                "local" => "Thehub'sowncomputer".to_owned(),
                "no-train" => "None,asyousaid".to_owned(),
                "training-off" => "trainingonthiscontentisturnedoff".to_owned(),
                "provider-named" => "maygotothisprovider".to_owned(),
                "read_only" => "Readonly".to_owned(),
                "004917" => r#"["004","917"]"#.to_owned(),
                "device" | "desktop" | "export" | "backup" | "pin" | "set" | "install"
                | "upgrade" | "1792342800000" | SIGNING_KEY => continue,
                right if EVERY_RIGHT.contains(&right) => continue,
                other => other.replace(' ', ""),
            };
            assert!(text.contains(&said), "{kind:?} leaves out {member}: {text}");
        }
    }
}

#[test]
fn a_record_with_more_than_its_layout_knows_is_refused() {
    let nested = [
        (Kind::PluginInstall, "to"),
        (Kind::PluginUpgrade, "from"),
        (Kind::PluginUpgrade, "to"),
    ];
    let whole = Kind::ALL.map(|kind| (kind, ""));
    for (kind, inside) in whole.into_iter().chain(nested) {
        let mut record = subject(kind);
        assert!(laid_out(kind, &record).is_some(), "{kind:?}");
        let members = match inside {
            "" => &mut record,
            member => &mut record[member],
        };
        members["later"] = json!("A member that nobody would see");
        assert!(laid_out(kind, &record).is_none(), "{kind:?} {inside}");
    }
    for (kind, member, value) in [
        (Kind::PairConfirm, "role", json!("browser")),
        (Kind::PairConfirm, "preset", json!("kiosk")),
        (Kind::PairConfirm, "capabilities", json!(["read", "erase"])),
        (Kind::AccountConnect, "channel", json!("phone")),
        (Kind::AccountConnect, "mode", json!("organize")),
        (Kind::AccountDisconnect, "channel", json!("phone")),
        (Kind::AccountModeFull, "channel", json!("phone")),
        (Kind::RoutingLoosen, "channel", json!("phone")),
        (Kind::RoutingLoosen, "destination", json!("cloud-tool")),
        (Kind::RoutingLoosen, "training", json!("may-train")),
        (Kind::RoutingLoosen, "endpoint", json!("api.example.test")),
        (
            Kind::RoutingLoosen,
            "acknowledgements",
            json!(["training-off", "costs-money"]),
        ),
        (Kind::AutoDraftEnable, "channel", json!("phone")),
        (Kind::AutoDraftEnable, "destination", json!("cloud-tool")),
        (Kind::DeviceCapabilities, "current", json!(["erase"])),
        (
            Kind::DeviceCapabilities,
            "capabilities",
            json!(["read", "erase"]),
        ),
        (Kind::DataExport, "scope", json!("everything")),
        (Kind::DataExport, "channel", json!("chat")),
        (Kind::DataBackup, "scope", json!("everything")),
        (Kind::PluginInstall, "intent", json!("replace")),
        (Kind::ToolSecretSet, "intent", json!("remove")),
        (Kind::ToolSecretSet, "profile", json!("responses-plan-v1")),
        (Kind::ToolSecretSet, "endpoint", json!("api.example.test")),
        (Kind::PinChange, "scope", json!("key")),
    ] {
        let mut record = subject(kind);
        record[member] = value;
        assert!(laid_out(kind, &record).is_none(), "{kind:?} {member}");
    }
}

#[test]
fn every_record_of_the_shared_vectors_has_a_full_layout() {
    let vectors = [
        include_str!("../../../../../../spec/vectors/device-api/admin.json"),
        include_str!("../../../../../../spec/vectors/device-api/addresses.json"),
        include_str!("../../../../../../spec/vectors/device-api/cases.json"),
        include_str!("../../../../../../spec/vectors/device-api/policy.json"),
        include_str!("../../../../../../spec/vectors/device-api/secret.json"),
    ]
    .map(|text| serde_json::from_str::<Value>(text).unwrap());
    for kind in Kind::ALL {
        let schema = match kind {
            Kind::PairConfirm => "PairConfirmSubject",
            Kind::AccountConnect => "AdminAccountConnectSubject",
            Kind::AccountDisconnect | Kind::AccountModeFull => "AdminAccountSubject",
            Kind::RoutingLoosen => "AdminRoutingLoosenSubject",
            Kind::AutoDraftEnable => "AdminAutoDraftEnableSubject",
            Kind::BindAddressAdd => "AdminBindAddressSubject",
            Kind::AdvertisedAddressesSet => "AdminAdvertisedAddressesSubject",
            Kind::DeviceCapabilities => "AdminDeviceCapabilitiesSubject",
            Kind::DataExport => "AdminDataExportSubject",
            Kind::DataBackup => "AdminDataBackupSubject",
            Kind::ToolSecretSet => "AdminSecretSetSubject",
            Kind::PinChange => "AdminPinChangeSubject",
            Kind::PluginInstall => "AdminPluginInstallSubject",
            Kind::PluginUpgrade => "AdminPluginUpgradeSubject",
        };
        let valid: Vec<&Value> = vectors
            .iter()
            .flat_map(|vectors| vectors["cases"].as_array().unwrap())
            .filter(|case| case["schema"] == schema && case["valid"] == true)
            .collect();
        assert!(!valid.is_empty(), "{schema}");
        for case in valid {
            // An explanation of another version isn't in this window.
            let version = &case["value"]["disclosureVersion"];
            let explained = kind == Kind::AccountConnect || version.is_null() || *version == 1;
            let blocks = laid_out(kind, &case["value"]);
            assert_eq!(blocks.is_some(), explained, "{kind:?} {}", case["id"]);
        }
    }
}

#[test]
fn hostile_text_in_any_field_is_marked_and_can_not_look_like_the_form() {
    let mut connect = subject(Kind::AccountConnect);
    connect["address"] = json!("оwner@xn--80ak6aa92e.com");
    let blocks = layout(Kind::AccountConnect, &connect);
    let facts = facts(&blocks);
    let note = fact(&facts, "Address")["note"].as_str().unwrap().to_owned();
    assert!(note.contains("International name"), "{note}");
    assert!(note.contains("Unusual letters: U+043E"), "{note}");
    assert!(shown(&blocks).contains("Address as it displays"));

    let mut chat = subject(Kind::AccountConnect);
    let map = chat.as_object_mut().unwrap();
    map.remove("address");
    map.insert("channel".into(), json!("chat"));
    map.insert("teamId".into(), Value::Null);
    map.insert("selfUserId".into(), json!("\"}],\"title\":\"x"));
    map.insert("mode".into(), json!("full"));
    let blocks = layout(Kind::AccountConnect, &chat);
    let facts = self::facts(&blocks);
    assert_eq!(fact(&facts, "Service")["value"], json!(["Chat"]));
    assert_eq!(fact(&facts, "Workspace")["value"], json!(["None"]));
    assert_eq!(fact(&facts, "User")["value"], json!(["\"}],\"title\":\"x"]));
    assert_eq!(fact(&facts, "Mode")["value"], json!(["Read and send"]));

    let mut provider = subject(Kind::RoutingLoosen);
    provider["providerName"] = json!("Test          provider");
    provider["endpoint"] = json!("https://xn--80ak6aa92e.example:8443/v1");
    let blocks = layout(Kind::RoutingLoosen, &provider);
    let marked = json!(["Test", {"mark": "U+0020", "times": 10}, "provider"]);
    let facts = self::facts(&blocks);
    let name = fact(&facts, "AI provider");
    assert_eq!(name["value"], marked);
    assert!(name["note"].as_str().unwrap().contains("proves nothing"));
    let named = serde_json::to_value(blocks.last()).unwrap();
    assert_eq!(named["detail"], marked);
    let note = fact(&facts, "Sent to")["note"].as_str().unwrap();
    assert!(note.contains("International name"), "{note}");
    assert_eq!(listed(&facts, "Its name as it displays").len(), 1);

    // The contract refuses a name with invisible letters. Wide gaps and look-alikes stay visible.
    let mut device = subject(Kind::DeviceCapabilities);
    device["name"] = json!("Confirm\u{200b}ed");
    assert_eq!(
        read(
            &asked(Kind::DeviceCapabilities),
            &review(Kind::DeviceCapabilities, &device)
        )
        .unwrap_err(),
        Refusal::Invalid
    );
    device["name"] = json!("Laptop          004917");
    let blocks = layout(Kind::DeviceCapabilities, &device);
    let facts = self::facts(&blocks);
    assert_eq!(
        fact(&facts, "Name")["value"],
        json!(["Laptop", {"mark": "U+0020", "times": 10}, "004917"])
    );
    assert_eq!(fact(&facts, "New rights")["value"], json!(["write drafts"]));

    let mut plugin = subject(Kind::PluginInstall);
    plugin["pluginId"] = json!("gmail\u{202e}live");
    let blocks = layout(Kind::PluginInstall, &plugin);
    assert_eq!(
        fact(&self::facts(&blocks), "Plugin")["value"],
        json!(["gmail", {"mark": "U+202E", "times": 1}, "live"])
    );
}

#[test]
fn a_debug_print_holds_nothing_of_the_record() {
    let kind = Kind::PairConfirm;
    let operation = read(&asked(kind), &review(kind, &subject(kind))).unwrap();
    assert_eq!(format!("{operation:?}"), "Operation(pair-confirm)");
}
