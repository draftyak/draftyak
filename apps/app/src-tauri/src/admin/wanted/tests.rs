use std::{collections::BTreeMap, sync::Arc, time::Duration};

use draftyak_protocol::hash::jcs_sha256;
use serde_json::json;
use zeroize::Zeroizing;

use super::{CLOSE, CONTINUE, WantedPanel};
use crate::{
    admin::{
        differing::Differing,
        panel::{
            AGAIN, PIN as FIELD,
            tests::{actions, fields, press, ticked, timer, words},
        },
    },
    approval::{
        admin_confirm::tests::{FakeHub, PIN},
        operation::{
            Asked, Kind,
            tests::{named, subject},
        },
        panel::{Next, Panel, Press},
    },
};

async fn open(hub: &FakeHub, asked: Asked) -> Result<WantedPanel, &'static str> {
    let client = Arc::new(hub.clone());
    WantedPanel::open(client, timer(hub), Differing::default(), asked).await
}

async fn opened(kind: Kind) -> (FakeHub, WantedPanel) {
    let hub = FakeHub::new().await;
    let panel = open(&hub, named(kind)).await.unwrap();
    (hub, panel)
}

fn ticks(names: &[&str]) -> Press {
    let checks = names.iter().map(|name| ((*name).to_owned(), true));
    Press {
        action: CONTINUE.to_owned(),
        checks: checks.collect::<BTreeMap<_, _>>(),
        ..Press::default()
    }
}

/// The press that leads on, with `text` in the form's one entry.
fn typed(panel: &WantedPanel, text: &str) -> Press {
    let mut press = press(CONTINUE, None);
    let [entry] = &fields(&panel.form())[..] else {
        panic!("the form has another number of entries");
    };
    let text = Zeroizing::new(text.to_owned());
    press.typed.insert(entry.clone(), text);
    press
}

/// What the form says after a press that didn't lead on.
async fn problem(panel: &mut WantedPanel, press: Press) -> String {
    assert!(matches!(panel.press(press).await, Next::Again));
    panel.form().problem.unwrap()
}

/// The form of the operation that a press leads to.
async fn next(panel: &mut WantedPanel, press: Press) -> Box<dyn Panel> {
    match panel.press(press).await {
        Next::Open(next) => next,
        _ => panic!("no operation was made: {:?}", panel.form().problem),
    }
}

#[tokio::test]
async fn the_owner_ticks_the_rights_and_confirms_the_record_with_them() {
    let (hub, mut panel) = opened(Kind::DeviceCapabilities).await;
    let form = panel.form();
    assert_eq!(form.title, "Give a device more rights");
    assert_eq!(actions(&form), [CONTINUE, CLOSE]);
    assert!(ticked(&form).is_empty() && !form.waiting);
    for right in [
        "It may read mail and messages",
        "It may write drafts",
        "It may sort and archive",
        "It may approve sending and new devices",
        "It may change accounts, devices and settings",
    ] {
        assert!(words(&form).contains(right), "{right}");
    }

    let mut confirmation = next(&mut panel, ticks(&["organize", "read"])).await;
    let shown = words(&confirmation.form());
    assert!(shown.contains("sort and archive") && !shown.contains("write drafts"));
    confirmation.press(press("confirm", Some(PIN))).await;
    let state = hub.state();
    assert_eq!(state.effects.len(), 1);
    assert_eq!(state.effects[0]["kind"], "security.device-capabilities");
}

#[tokio::test]
async fn rights_that_can_not_be_given_are_explained_and_stay_ticked() {
    let (hub, mut panel) = opened(Kind::DeviceCapabilities).await;
    let none = problem(&mut panel, ticks(&[])).await;
    assert_eq!(none, "Tick at least one box.");
    assert_eq!(hub.state().routes, ["status"], "nothing is asked for it");

    for (code, words) in [
        (
            "STALE",
            "The device can't get exactly these rights. Tick all that it has now and at least one \
             more. No device gets more than its kind may have.",
        ),
        ("NOT_FOUND", "The hub doesn't know this device any more."),
        ("INVALID_REQUEST", "This hub can't do this yet."),
        ("UNAVAILABLE", "The hub didn't answer."),
    ] {
        hub.state().refused = Some(("new-operation", code));
        let problem = problem(&mut panel, ticks(&["read", "admin"])).await;
        assert!(problem.starts_with(words), "{code}: {problem}");
        assert_eq!(ticked(&panel.form()), ["read", "admin"]);
    }

    hub.state().refused = None;
    hub.state().subject = Some(subject(Kind::DeviceCapabilities));
    let other = problem(&mut panel, ticks(&["read", "organize"])).await;
    assert!(other.starts_with("The hub answered with something else"));
    assert!(!hub.state().routes.contains(&"challenge"));
}

#[tokio::test]
async fn a_typed_value_is_signed_in_the_contracts_spelling() {
    for (kind, text, member, value) in [
        (
            Kind::BindAddressAdd,
            "  192.168.1.20:7444 ",
            "address",
            json!("192.168.1.20:7444"),
        ),
        (
            Kind::BindAddressAdd,
            "[FD00:0:0::20]:7444",
            "address",
            json!("[fd00::20]:7444"),
        ),
        (
            Kind::AdvertisedAddressesSet,
            "HUB.example.test:7443, [FD00::20]:7443",
            "addresses",
            json!(["hub.example.test:7443", "[fd00::20]:7443"]),
        ),
        (Kind::AdvertisedAddressesSet, " ", "addresses", json!([])),
        (
            Kind::DataExport,
            &format!(" age1{} ", "p".repeat(58)),
            "recipient",
            json!(format!("age1{}", "p".repeat(58))),
        ),
    ] {
        let (hub, mut panel) = opened(kind).await;
        assert_eq!(panel.form().title, kind.title());
        let entered = typed(&panel, text);
        let mut confirmation = next(&mut panel, entered).await;
        assert_eq!(confirmation.form().title, kind.title());
        confirmation.press(press("confirm", Some(PIN))).await;
        let mut record = subject(kind);
        record[member] = value;
        let state = hub.state();
        assert_eq!(state.effects.len(), 1, "{kind:?} {text}");
        assert_eq!(state.effects[0]["digest"], jcs_sha256(&record).unwrap());
    }
}

#[tokio::test]
async fn a_name_that_was_left_out_is_named_before_the_pin() {
    let (hub, mut panel) = opened(Kind::AdvertisedAddressesSet).await;
    assert!(words(&panel.form()).contains("They take the place of the whole list so far"));
    let (name, number) = ("hub.example.test:7443", "192.168.1.20:7443");
    let record = json!({"current": [name, number], "addresses": [number]});
    hub.state().subject = Some(record);
    let entered = typed(&panel, number);
    let form = next(&mut panel, entered).await.form();
    assert!(words(&form).contains("The hub stops answering to a name that leaves the list."));
    assert_eq!(fields(&form), [FIELD]);
}

#[tokio::test]
async fn a_value_that_can_not_be_right_never_reaches_the_hub() {
    let nine: Vec<String> = (1..10).map(|at| format!("10.0.0.{at}:7443")).collect();
    let nine = nine.join(" ");
    let (long, capitals) = (
        format!("age1{}", "q".repeat(59)),
        format!("AGE1{}", "Q".repeat(58)),
    );
    for (kind, problem_of_it, texts) in [
        (
            Kind::BindAddressAdd,
            "Enter one IP address and a port from 1024 to 65535, such as 192.168.1.20:7443.",
            vec![
                "",
                "192.168.1.20",
                "192.168.1.20:80",
                "192.168.1.20:65536",
                "hub.example.test:7443",
                "0.0.0.0:7443",
                "[::]:7443",
                "https://192.168.1.20:7443",
                "192.168.1.20:7443 192.168.1.21:7443",
            ],
        ),
        (
            Kind::AdvertisedAddressesSet,
            "Enter up to eight different addresses, each with its port, such as 192.168.1.20:7443.",
            vec![
                "hub.example.test",
                "192.168.1.20:7443 hub",
                "192.168.1.20:7443,192.168.1.20:7443",
                &nine,
            ],
        ),
        (
            Kind::DataExport,
            "This isn't a public age key. One starts with age1 and has 62 characters.",
            vec!["", "age1", "ssh-ed25519 AAAA", &long, &capitals],
        ),
    ] {
        let (hub, mut panel) = opened(kind).await;
        for text in texts {
            let press = typed(&panel, text);
            assert_eq!(problem(&mut panel, press).await, problem_of_it, "{text}");
        }
        assert_eq!(hub.state().routes, ["status"]);
    }
}

#[tokio::test]
async fn a_refusal_of_the_hub_is_explained_for_the_value() {
    for (kind, code, words) in [
        (
            Kind::BindAddressAdd,
            "INVALID_REQUEST",
            "The hub can't open this address. Its computer has to have the address right now",
        ),
        (
            Kind::BindAddressAdd,
            "STALE",
            "The hub can't open this address. It is open already",
        ),
        (
            Kind::AdvertisedAddressesSet,
            "INVALID_REQUEST",
            "The hub can't put this into a code.",
        ),
        (
            Kind::AdvertisedAddressesSet,
            "STALE",
            "New pairing codes name exactly these addresses already.",
        ),
        (
            Kind::DataExport,
            "INVALID_REQUEST",
            "The hub didn't take this key. Copy it again, because one character may be wrong. If \
             it is right, this hub can't export yet.",
        ),
        (
            Kind::DataExport,
            "STALE",
            "This account can't be exported. It isn't connected, or this hub can't export one of \
             its kind.",
        ),
        (
            Kind::DataExport,
            "NOT_FOUND",
            "The hub doesn't know this account any more.",
        ),
    ] {
        let (hub, mut panel) = opened(kind).await;
        hub.state().refused = Some(("new-operation", code));
        let text = match kind {
            Kind::DataExport => format!("age1{}", "p".repeat(58)),
            _ => "192.168.1.20:7444".to_owned(),
        };
        let (first, second) = (typed(&panel, &text), typed(&panel, &text));
        let problem = problem(&mut panel, first).await;
        assert!(problem.starts_with(words), "{kind:?} {code}: {problem}");
        hub.state().refused = None;
        next(&mut panel, second).await;
    }
}

#[tokio::test]
async fn a_secret_key_is_never_sent_or_shown_again() {
    let (hub, mut panel) = opened(Kind::DataExport).await;
    for secret in [
        format!("AGE-SECRET-KEY-1{}", "Q".repeat(58)),
        format!(" age-secret-key-1{}", "q".repeat(58)),
        "AGE-SECRET-KEY-PQ-1QQ".to_owned(),
        "# public key: age1qqq AGE-SECRET-KEY-1QQ".to_owned(),
    ] {
        let entry = fields(&panel.form());
        let press = typed(&panel, &secret);
        let problem = problem(&mut panel, press).await;
        assert!(problem.starts_with("There is a secret key in this text. It wasn't sent"));
        assert_ne!(fields(&panel.form()), entry, "the page would keep the text");
        let form = words(&panel.form()).to_lowercase();
        assert!(!form.contains(secret.trim().to_lowercase().as_str()));
    }
    assert_eq!(hub.state().routes, ["status"]);
    let press = typed(&panel, &format!("age1{}", "p".repeat(58)));
    next(&mut panel, press).await;
}

#[tokio::test]
async fn a_new_request_for_an_old_value_is_explained_as_well() {
    let (hub, mut panel) = opened(Kind::BindAddressAdd).await;
    let entered = typed(&panel, "192.168.1.20:7444");
    let mut confirmation = next(&mut panel, entered).await;
    hub.pass(Duration::from_secs(121));
    hub.state().refused = Some(("new-operation", "STALE"));
    assert!(matches!(
        confirmation.press(press(AGAIN, None)).await,
        Next::Again
    ));
    let problem = confirmation.form().problem.unwrap();
    assert!(problem.starts_with("The hub can't open this address. It is open already"));
}

#[tokio::test]
async fn a_device_that_may_not_ask_for_it_sees_no_form() {
    let hub = FakeHub::new().await;
    hub.state().capabilities.retain(|held| *held != "admin");
    let refused = open(&hub, named(Kind::DeviceCapabilities)).await;
    assert_eq!(refused.err(), Some("DEVICE_CAPABILITY_MISSING"));

    let (_, mut panel) = opened(Kind::DeviceCapabilities).await;
    assert!(matches!(panel.press(press(CLOSE, None)).await, Next::Close));
}
