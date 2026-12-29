use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use draftyak_protocol::sign::base64url_encode;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{AGAIN, AdminPanel, CLOSE, CONFIRM, DIFFER, MATCH, PIN as FIELD, Timer};
use crate::{
    admin::differing::Differing,
    approval::{
        admin_confirm::{
            explain,
            tests::{FakeHub, PIN, START},
        },
        desk::{Desk, PANEL_CHECK_REQUIRED},
        operation::{
            Asked, Kind,
            tests::{asked, subject},
        },
        panel::{Block, Form, Next, Panel, Press},
        time::Clock,
    },
};

/// This computer's time runs with the hub's.
pub(crate) fn timer(hub: &FakeHub) -> Timer {
    let (hub, clock) = (hub.clone(), hub.clone());
    Timer::new(
        move || Duration::from_millis(hub.state().now),
        move || Clock::new(START + clock.state().now, Some("America/New_York")),
    )
}

pub(crate) fn press(action: &str, pin: Option<&str>) -> Press {
    let mut press = Press {
        action: action.to_owned(),
        ..Press::default()
    };
    if let Some(pin) = pin {
        let pin = Zeroizing::new(pin.to_owned());
        press.typed.insert(FIELD.to_owned(), pin);
    }
    press
}

/// The buttons that the form offers, in order.
pub(crate) fn actions(form: &Form) -> Vec<&'static str> {
    form.buttons.iter().map(|button| button.action).collect()
}

pub(crate) fn words(form: &Form) -> String {
    serde_json::to_string(form).unwrap()
}

/// A form is shown with the names of its fields that take typed text.
pub(crate) fn fields(form: &Form) -> Vec<String> {
    let blocks = serde_json::to_value(&form.blocks).unwrap();
    blocks
        .as_array()
        .unwrap()
        .iter()
        .filter(|block| ["secret", "entry"].contains(&block["kind"].as_str().unwrap()))
        .map(|block| block["name"].as_str().unwrap().to_owned())
        .collect()
}

/// The names of the boxes in a form that are ticked.
pub(crate) fn ticked(form: &Form) -> Vec<&'static str> {
    let boxes = form.blocks.iter().filter_map(|block| match block {
        Block::Check { name, on: true, .. } => Some(*name),
        _ => None,
    });
    boxes.collect()
}

/// What the page of the window gets right now, and what a failed check would print.
pub(crate) fn dump(desk: &Desk) -> String {
    let clock = Clock::new(START, None);
    let page = |path: &str| {
        let (_, body) = desk.page(path, &clock).unwrap();
        String::from_utf8(body.into_owned()).unwrap()
    };
    let (form, moment) = (page("/review.json"), page("/clock.json"));
    format!("{form}{moment}{:?}", desk.shown())
}

/// The step of a hub on the wire that writes `body` as its answer twice in a row.
pub(crate) fn twice(body: &Value) -> Value {
    let body = body.to_string();
    let answer = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    );
    json!({"raw": base64url_encode(answer.repeat(2).as_bytes())})
}

async fn open(hub: &FakeHub, asked: Asked) -> Result<AdminPanel, &'static str> {
    let differing = Differing::default();
    AdminPanel::open(Arc::new(hub.clone()), timer(hub), differing, asked).await
}

async fn opened(kind: Kind) -> (FakeHub, AdminPanel) {
    let hub = FakeHub::new().await;
    let panel = open(&hub, asked(kind)).await.unwrap();
    (hub, panel)
}

async fn again(panel: &mut AdminPanel, action: &str, pin: Option<&str>) -> Form {
    assert!(matches!(panel.press(press(action, pin)).await, Next::Again));
    panel.form()
}

#[tokio::test]
async fn each_kind_is_shown_confirmed_with_the_pin_and_done() {
    let kinds = Kind::ALL
        .into_iter()
        .filter(|kind| kind.confirmable() && !kind.takes_secret());
    for kind in kinds {
        let (hub, mut panel) = opened(kind).await;
        if kind == Kind::PairConfirm {
            again(&mut panel, MATCH, None).await;
        }
        let form = panel.form();
        assert_eq!(form.title, kind.title());
        assert_eq!(actions(&form), [CONFIRM, CLOSE], "{kind:?}");
        assert_eq!(fields(&form), [FIELD]);
        assert!(form.waiting && form.problem.is_none());
        assert!(words(&form).contains("This request ends at 13:02:00."));

        let done = again(&mut panel, CONFIRM, Some(PIN)).await;
        assert!(words(&done).contains(kind.accepted()), "{}", words(&done));
        assert_eq!(actions(&done), [CLOSE]);
        assert!(!done.waiting);
        assert_eq!(hub.state().effects.len(), 1);

        // A second press of the same button finds nothing to confirm.
        let still = again(&mut panel, CONFIRM, Some(PIN)).await;
        assert_eq!(words(&still), words(&done));
        assert_eq!(hub.state().effects.len(), 1);
        assert!(matches!(panel.press(press(CLOSE, None)).await, Next::Close));
    }
}

#[tokio::test]
async fn a_new_device_needs_the_comparison_before_the_pin() {
    let (hub, mut panel) = opened(Kind::PairConfirm).await;
    let form = panel.form();
    assert_eq!(actions(&form), [MATCH, DIFFER, CLOSE]);
    assert!(fields(&form).is_empty(), "no PIN before the comparison");
    let early = again(&mut panel, CONFIRM, Some(PIN)).await;
    assert_eq!(actions(&early), [MATCH, DIFFER, CLOSE]);
    assert_eq!(hub.state().effects.len(), 0);

    let differ = again(&mut panel, DIFFER, None).await;
    assert_eq!(actions(&differ), [CLOSE]);
    assert!(words(&differ).contains("The device was not confirmed"));
    for action in [MATCH, CONFIRM, AGAIN] {
        again(&mut panel, action, Some(PIN)).await;
    }
    assert_eq!(actions(&panel.form()), [CLOSE]);
    let state = hub.state();
    assert_eq!(state.effects.len(), 0);
    assert!(!state.routes.contains(&"challenge"));
}

#[tokio::test]
async fn digits_that_were_found_different_are_not_shown_again() {
    let (hub, differing) = (FakeHub::new().await, Differing::default());
    let open = || {
        let (hub, timer) = (Arc::new(hub.clone()), timer(&hub));
        AdminPanel::open(hub, timer, differing.clone(), asked(Kind::PairConfirm))
    };
    for action in [MATCH, CLOSE, DIFFER] {
        let mut panel = open().await.unwrap();
        panel.press(press(action, None)).await;
    }
    let refused = open().await.err();
    assert_eq!(refused, Some("PAIR_DIGITS_DIFFERED"));
    assert_eq!(
        explain("PAIR_DIGITS_DIFFERED"),
        "You said that this device shows other digits. Pair it again with a new code."
    );

    let mut paired_again = subject(Kind::PairConfirm);
    paired_again["sas"] = json!("550011");
    hub.state().subject = Some(paired_again);
    let panel = open().await.unwrap();
    assert!(words(&panel.form()).contains(r#""groups":["550","011"]"#));
}

#[tokio::test]
async fn an_ended_request_is_replaced_and_never_extended() {
    let (hub, mut panel) = opened(Kind::AccountDisconnect).await;
    hub.pass(Duration::from_secs(80));
    assert!(panel.refresh().is_none());
    assert!(words(&panel.form()).contains("This request ends at 13:02:00."));
    hub.pass(Duration::from_secs(40));
    let ended = panel.form();
    assert!(words(&ended).contains("ended after two minutes"));
    assert_eq!(actions(&ended), [AGAIN, CLOSE]);
    assert!(fields(&ended).is_empty() && !ended.waiting);
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    assert!(panel.refresh().is_none());

    let asked = hub.state().routes.len();
    again(&mut panel, CONFIRM, Some(PIN)).await;
    assert_eq!(hub.state().routes.len(), asked, "nothing is asked for it");

    let fresh = again(&mut panel, AGAIN, None).await;
    assert!(words(&fresh).contains("This request ends at 13:04:00."));
    assert!(!words(&fresh).contains("Read it again"));
    again(&mut panel, CONFIRM, Some(PIN)).await;
    let state = hub.state();
    assert_eq!(state.effects.len(), 1);
    assert_eq!(
        state.effects[0]["op"], "01JAZ3W3B6Q8M2V0G5T9K4X002",
        "the second operation, not the first"
    );
}

#[tokio::test]
async fn starting_again_works_before_the_window_noticed_the_end() {
    let (hub, mut panel) = opened(Kind::DataBackup).await;
    hub.pass(Duration::from_secs(120));
    assert_eq!(actions(&panel.form()), [AGAIN, CLOSE]);
    let fresh = again(&mut panel, AGAIN, None).await;
    assert_eq!(actions(&fresh), [CONFIRM, CLOSE]);
}

#[tokio::test]
async fn a_new_request_that_says_something_else_is_marked() {
    let (hub, mut panel) = opened(Kind::PairConfirm).await;
    again(&mut panel, MATCH, None).await;
    hub.pass(Duration::from_secs(121));
    let mut changed = subject(Kind::PairConfirm);
    changed["sas"] = json!("550011");
    hub.state().subject = Some(changed);
    let fresh = again(&mut panel, AGAIN, None).await;
    assert!(words(&fresh).contains("This isn't what the last request said"));
    assert!(words(&fresh).contains(r#""groups":["550","011"]"#));
    assert_eq!(
        actions(&fresh),
        [MATCH, DIFFER, CLOSE],
        "the digits are compared anew"
    );
}

#[tokio::test]
async fn a_wrong_pin_is_said_and_the_same_request_goes_on() {
    let (hub, mut panel) = opened(Kind::AccountModeFull).await;
    for (pin, problem) in [
        (None, "A PIN has 6 to 64 digits."),
        (Some("12345"), "A PIN has 6 to 64 digits."),
        (Some("135790"), "That PIN isn't right."),
    ] {
        let form = again(&mut panel, CONFIRM, pin).await;
        assert_eq!(form.problem.as_deref(), Some(problem));
        assert_eq!(actions(&form), [CONFIRM, CLOSE]);
        assert!(!words(&form).contains("135790"), "a typed PIN is shown");
    }
    for _ in 0..4 {
        again(&mut panel, CONFIRM, Some("135790")).await;
    }
    let locked = panel.form();
    assert!(locked.problem.unwrap().contains("locked"));
    assert_eq!(hub.state().effects.len(), 0);

    let (hub, mut panel) = opened(Kind::AccountModeFull).await;
    again(&mut panel, CONFIRM, Some("135790")).await;
    let done = again(&mut panel, CONFIRM, Some(PIN)).await;
    assert!(done.problem.is_none());
    assert_eq!(hub.state().effects.len(), 1);
    assert_eq!(hub.state().made, 3, "one operation and two challenges");
}

#[tokio::test]
async fn a_restart_a_revoked_device_and_a_changed_record_end_the_request() {
    let gone = "The hub no longer has this request. It ended, it was used, the hub restarted, or \
                something that it names has changed.";
    for (what, words_of_it) in [
        ("restart", gone),
        ("stale", gone),
        ("revoked", "This device may not do this on this hub."),
        ("changed", "Nothing was confirmed."),
    ] {
        let (hub, mut panel) = opened(Kind::AccountDisconnect).await;
        match what {
            "restart" => hub.restart(),
            "stale" => hub.state().refused = Some(("admin", "STALE")),
            "revoked" => hub.state().capabilities.clear(),
            _ => {
                hub.state().edit = Some(Box::new(|route, answer: &mut Value| {
                    if route == "operation-review" {
                        let ends = answer["expiresAt"].as_u64().unwrap();
                        answer["expiresAt"] = json!(ends + 1);
                    }
                }));
            }
        }
        let form = again(&mut panel, CONFIRM, Some(PIN)).await;
        assert!(words(&form).contains(words_of_it), "{what}: {form:?}");
        assert_eq!(actions(&form), [AGAIN, CLOSE]);
        assert_eq!(hub.state().effects.len(), 0);
    }
}

/// The confirmation with the right PIN and every box ticked.
fn all_ticked(panel: &AdminPanel) -> Press {
    let mut press = press(CONFIRM, Some(PIN));
    for block in panel.form().blocks {
        if let Block::Check { name, .. } = block {
            press.checks.insert(name.to_owned(), true);
        }
    }
    press
}

#[tokio::test]
async fn a_provider_is_only_allowed_with_every_box_ticked() {
    let (hub, panel) = opened(Kind::RoutingLoosen).await;
    let all = all_ticked(&panel);
    assert_eq!(all.checks.len(), 2);
    let desk = Desk::default();
    let serial = desk.open(Box::new(panel));
    for left_out in all.checks.keys() {
        let mut press = press(CONFIRM, Some(PIN));
        press.checks.clone_from(&all.checks);
        press.checks.insert(left_out.clone(), false);
        let refused = desk.press(serial, press, &Clock::new(START, None));
        assert_eq!(refused.err(), Some(PANEL_CHECK_REQUIRED), "{left_out}");
    }
    assert!(desk.press(serial, all, &Clock::new(START, None)).is_ok());
    assert!(!hub.state().routes.contains(&"challenge"));
}

#[tokio::test]
async fn boxes_stay_ticked_until_there_is_a_new_request() {
    let (hub, mut panel) = opened(Kind::RoutingLoosen).await;
    assert!(ticked(&panel.form()).is_empty());
    let mut wrong = all_ticked(&panel);
    let pin = Zeroizing::new("135790".to_owned());
    wrong.typed.insert(FIELD.to_owned(), pin);
    panel.press(wrong).await;
    assert_eq!(ticked(&panel.form()), ["training-off", "provider-named"]);
    hub.pass(Duration::from_secs(121));
    let fresh = again(&mut panel, AGAIN, None).await;
    assert!(ticked(&fresh).is_empty());
    let all = all_ticked(&panel);
    panel.press(all).await;
    assert_eq!(hub.state().effects.len(), 1);
}

#[tokio::test]
async fn an_uncertain_end_offers_no_second_try() {
    let (hub, mut panel) = opened(Kind::AccountDisconnect).await;
    hub.state().lost = Some(("admin", true));
    let form = again(&mut panel, CONFIRM, Some(PIN)).await;
    assert!(words(&form).contains("It isn't certain whether the hub did this."));
    assert_eq!(actions(&form), [CLOSE]);
    for action in [CONFIRM, AGAIN] {
        again(&mut panel, action, Some(PIN)).await;
    }
    assert_eq!(hub.state().effects.len(), 1);
}

#[tokio::test]
async fn what_follows_an_operation_begins_once_and_only_when_the_hub_may_have_it() {
    for (lost, follows) in [
        (None, 1),
        (Some(("admin", true)), 1),
        (Some(("admin", false)), 0),
    ] {
        let (hub, panel) = opened(Kind::DataBackup).await;
        let told = Arc::new(Mutex::new(Vec::new()));
        let own = told.clone();
        let mut panel = panel.followed_by(move |id| own.lock().unwrap().push(id));
        again(&mut panel, CONFIRM, Some("000000")).await;
        assert!(told.lock().unwrap().is_empty(), "the hub refused the PIN");
        hub.state().lost = lost;
        again(&mut panel, CONFIRM, Some(PIN)).await;
        assert_eq!(told.lock().unwrap().len(), follows, "{lost:?}");
        // One that still stands is confirmed now. Of any other nothing is left to confirm.
        again(&mut panel, CONFIRM, Some(PIN)).await;
        let operation = hub.state().effects[0]["op"].clone();
        assert_eq!(*told.lock().unwrap(), [operation.as_str().unwrap()]);
    }
}

#[tokio::test]
async fn a_closed_window_lets_go_of_what_would_follow() {
    let (_hub, panel) = opened(Kind::DataBackup).await;
    let told = Arc::new(());
    let own = told.clone();
    let mut panel = panel.followed_by(move |_| drop(own));
    assert_eq!(Arc::strong_count(&told), 2);
    panel.closed();
    assert_eq!(Arc::strong_count(&told), 1);
}

#[tokio::test]
async fn a_closed_window_ends_everything() {
    let (hub, mut panel) = opened(Kind::AccountDisconnect).await;
    panel.closed();
    let asked = hub.state().routes.len();
    for action in [CONFIRM, AGAIN, MATCH] {
        again(&mut panel, action, Some(PIN)).await;
    }
    assert!(panel.refresh().is_none());
    assert_eq!(hub.state().routes.len(), asked);
    assert!(panel.form().blocks.is_empty());
}

#[tokio::test]
async fn a_plugin_is_shown_with_its_hashes_and_can_not_be_confirmed() {
    for kind in [Kind::PluginInstall, Kind::PluginUpgrade] {
        let (hub, mut panel) = opened(kind).await;
        let form = panel.form();
        assert_eq!(actions(&form), [CLOSE]);
        assert!(fields(&form).is_empty());
        assert!(words(&form).contains("can't be confirmed in this window"));
        again(&mut panel, CONFIRM, Some(PIN)).await;
        assert!(!hub.state().routes.contains(&"challenge"));
    }
}

#[tokio::test]
async fn without_a_checked_operation_there_is_no_form() {
    let hub = FakeHub::new().await;
    hub.state().refused = Some(("new-operation", "FORBIDDEN"));
    let refused = open(&hub, asked(Kind::AccountConnect)).await;
    assert_eq!(refused.err(), Some("FORBIDDEN"));
}

#[test]
fn the_end_is_named_on_this_computers_clock_and_never_too_late() {
    let shows = |now: u64, zone: Option<&str>, end: u64| {
        let clock = Clock::new(now, zone);
        let timer = Timer::new(|| Duration::from_secs(40), move || clock.clone());
        timer.shows(Duration::from_millis(end))
    };
    let new_york = Some("America/New_York");
    for (now, zone, end, text) in [
        (START, new_york, 160_000, "13:02:00"),
        (START, new_york, 160_999, "13:02:00"),
        (START + 999, new_york, 161_000, "13:02:01"),
        (START, new_york, 10_000, "13:00:00"),
        (START, Some("Asia/Kathmandu"), 47_000, "22:45:07"),
        (START, None, 160_000, "17:02:00 UTC"),
        (0, new_york, 40_000, "19:00:00"),
    ] {
        assert_eq!(shows(now, zone, end), text);
    }
}

#[tokio::test]
async fn setting_the_clock_gives_a_request_no_more_time() {
    let hub = FakeHub::new().await;
    let behind = hub.clone();
    let timer = Timer::new(
        move || Duration::from_millis(behind.state().now),
        || Clock::new(START - 3_600_000, None),
    );
    let (client, backup) = (Arc::new(hub.clone()), asked(Kind::DataBackup));
    let mut panel = AdminPanel::open(client, timer, Differing::default(), backup)
        .await
        .unwrap();
    hub.pass(Duration::from_secs(120));
    assert!(matches!(panel.refresh(), Some(Next::Again)));
    assert_eq!(actions(&panel.form()), [AGAIN, CLOSE]);
}
