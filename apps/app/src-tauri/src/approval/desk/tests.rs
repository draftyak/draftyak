use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};

use serde_json::{Value, json};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::*;
use crate::approval::{
    panel::{Button, Item, Tone, Work},
    snapshot::tests::{Answers, EXPIRES_AT, email},
};

const NOW: u64 = EXPIRES_AT - 60 * 60_000;

fn clock() -> Clock {
    Clock::new(NOW, Some("America/Chicago"))
}

/// The action, the typed values and the boxes of one press.
type Taken = (String, Vec<(String, String)>, Vec<(String, bool)>);

/// What a panel saw, and what it is told to do next.
#[derive(Default)]
struct Script {
    presses: Vec<Taken>,
    next: Option<Next>,
    /// Holds a press back until it is told to go on.
    held: Option<oneshot::Receiver<()>>,
    refreshes: usize,
    refreshed: Option<Next>,
    waiting: bool,
    /// Nothing is left to do but to close it.
    over: bool,
    panics: bool,
}

#[derive(Clone, Default)]
struct Probe {
    script: Arc<Mutex<Script>>,
    closed: Arc<AtomicUsize>,
}

impl Probe {
    fn script(&self) -> MutexGuard<'_, Script> {
        self.script.lock().unwrap()
    }

    fn closed(&self) -> usize {
        self.closed.load(Ordering::SeqCst)
    }

    fn panel(&self) -> Box<dyn Panel> {
        Box::new(Sample {
            probe: self.clone(),
            forms: AtomicUsize::new(0),
            item: None,
        })
    }
}

struct Sample {
    probe: Probe,
    forms: AtomicUsize,
    item: Option<Item>,
}

impl Panel for Sample {
    fn form(&self) -> Form {
        let forms = self.forms.fetch_add(1, Ordering::SeqCst) + 1;
        let mut blocks = vec![
            Block::Secret {
                name: "pin",
                label: "PIN",
                hint: None,
                digits: true,
                max: 6,
            },
            Block::Entry {
                name: "code",
                label: "Code",
                hint: None,
                max: 4,
            },
            Block::Check {
                name: "read",
                label: "I have read it".into(),
                detail: None,
                required: true,
                on: false,
            },
            Block::Check {
                name: "extra",
                label: "Also this".into(),
                detail: None,
                required: false,
                on: false,
            },
        ];
        blocks.extend(self.item.clone().map(|view| Block::Review { view }));
        let button = |action, style, enabled| Button {
            action,
            label: "Button",
            style,
            enabled,
        };
        let script = self.probe.script();
        let buttons = if script.over {
            vec![button("close", Style::Plain, true)]
        } else {
            vec![
                button("go", Style::Main, true),
                button("skip", Style::Plain, true),
                button("wipe", Style::Danger, false),
            ]
        };
        Form {
            title: "Sample",
            blocks,
            problem: Some(format!("form {forms}")),
            buttons,
            waiting: script.waiting,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        let (held, next, panics) = {
            let mut script = self.probe.script();
            let typed = press.typed.iter();
            script.presses.push((
                press.action.clone(),
                typed
                    .map(|(name, value)| (name.clone(), value.to_string()))
                    .collect(),
                press.checks.clone().into_iter().collect(),
            ));
            (script.held.take(), script.next.take(), script.panics)
        };
        Box::pin(async move {
            assert!(!panics, "DYTEST a panel that breaks");
            if let Some(held) = held {
                let _ = held.await;
            }
            next.unwrap_or(Next::Again)
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        let mut script = self.probe.script();
        script.refreshes += 1;
        assert!(!script.panics, "DYTEST a panel that breaks");
        script.refreshed.take()
    }

    fn closed(&mut self) {
        self.probe.closed.fetch_add(1, Ordering::SeqCst);
    }
}

fn press(action: &str, typed: &[(&str, &str)], checks: &[(&str, bool)]) -> Press {
    Press {
        action: action.into(),
        typed: typed
            .iter()
            .map(|(name, value)| ((*name).into(), Zeroizing::new((*value).into())))
            .collect(),
        checks: checks
            .iter()
            .map(|(name, on)| ((*name).into(), *on))
            .collect(),
    }
}

fn go() -> Press {
    press("go", &[], &[("read", true)])
}

fn data(desk: &Desk, path: &str) -> Value {
    let (mime, body) = desk.page(path, &clock()).unwrap();
    assert_eq!(mime, "application/json");
    serde_json::from_slice(&body).unwrap()
}

fn refusal(desk: &Desk, serial: u64, press: Press) -> &'static str {
    match desk.press(serial, press, &clock()) {
        Ok(_) => panic!("the press was taken"),
        Err(code) => code,
    }
}

#[tokio::test]
async fn a_press_is_taken_once_and_its_outcome_has_the_next_number() {
    let (desk, probe) = (Desk::default(), Probe::default());
    let serial = desk.open(probe.panel());
    assert_eq!(data(&desk, "/review.json")["form"]["problem"], "form 1");
    let typed = [("pin", "123456"), ("code", "A-1é")];
    let checks = [("read", true), ("extra", false)];
    let taken = desk.press(serial, press("go", &typed, &checks), &clock());
    assert_eq!(taken.unwrap().run().await, Ok(After::Stay));
    assert_eq!(
        probe.script().presses,
        [(
            "go".to_owned(),
            vec![
                ("code".to_owned(), "A-1é".to_owned()),
                ("pin".to_owned(), "123456".to_owned())
            ],
            vec![("extra".to_owned(), false), ("read".to_owned(), true)],
        )]
    );
    let shown = data(&desk, "/review.json");
    assert_eq!(shown["serial"], serial + 1);
    assert_eq!(shown["form"]["problem"], "form 2");
    assert!(!shown.to_string().contains("123456"));
    assert_eq!(refusal(&desk, serial, go()), PANEL_CHANGED);
    assert_eq!(refusal(&desk, serial + 2, go()), PANEL_CHANGED);
    assert_eq!(probe.script().presses.len(), 1);
    assert_eq!(probe.closed(), 0);
}

#[test]
fn what_the_form_does_not_offer_never_reaches_the_panel() {
    let (desk, probe) = (Desk::default(), Probe::default());
    assert_eq!(refusal(&desk, 0, go()), PANEL_CLOSED);
    let serial = desk.open(probe.panel());
    let read = [("read", true)];
    for (press, code) in [
        (press("approve", &[], &read), PANEL_ACTION_REFUSED),
        (press("", &[], &read), PANEL_ACTION_REFUSED),
        (press("wipe", &[], &read), PANEL_ACTION_REFUSED),
        (press("go", &[("other", "1")], &read), PANEL_INPUT_REFUSED),
        (press("go", &[("read", "1")], &read), PANEL_INPUT_REFUSED),
        (
            press("go", &[("pin", "1234567")], &read),
            PANEL_INPUT_REFUSED,
        ),
        (
            press("go", &[("pin", "12345a")], &read),
            PANEL_INPUT_REFUSED,
        ),
        (
            press("go", &[("pin", "١٢٣٤٥٦")], &read),
            PANEL_INPUT_REFUSED,
        ),
        (
            press("go", &[("code", "ABCDE")], &read),
            PANEL_INPUT_REFUSED,
        ),
        (press("go", &[("code", "A\nB")], &read), PANEL_INPUT_REFUSED),
        (press("go", &[], &[("pin", true)]), PANEL_INPUT_REFUSED),
        (press("skip", &[], &[("other", true)]), PANEL_INPUT_REFUSED),
        (press("go", &[], &[]), PANEL_CHECK_REQUIRED),
        (press("go", &[], &[("read", false)]), PANEL_CHECK_REQUIRED),
        (press("go", &[], &[("extra", true)]), PANEL_CHECK_REQUIRED),
    ] {
        let action = press.action.clone();
        assert_eq!(refusal(&desk, serial, press), code, "{action}");
    }
    assert!(probe.script().presses.is_empty());
    // Only a main button needs the boxes.
    assert!(
        desk.press(serial, press("skip", &[], &[]), &clock())
            .is_ok()
    );
}

#[tokio::test]
async fn the_clock_switches_the_main_button_of_a_review_off() {
    let probe = Probe::default();
    let review = Answers::new(&email(), &json!([])).check().unwrap();
    let item = Item::new(review, &clock()).unwrap();
    let desk = Desk::default();
    let serial = desk.open(Box::new(Sample {
        probe: probe.clone(),
        forms: AtomicUsize::new(0),
        item: Some(item),
    }));
    let ended = Clock::new(EXPIRES_AT, Some("America/Chicago"));
    let tick = |clock: &Clock| -> Value {
        serde_json::from_slice(&desk.page("/clock.json", clock).unwrap().1).unwrap()
    };
    assert_eq!(tick(&clock())["blocked"], false);
    assert_eq!(tick(&ended)["blocked"], true);
    assert_eq!(
        desk.press(serial, go(), &ended).err(),
        Some("APPROVAL_REQUEST_ENDED")
    );
    assert!(probe.script().presses.is_empty());
    let taken = desk.press(serial, press("skip", &[], &[]), &ended).unwrap();
    assert_eq!(taken.run().await, Ok(After::Stay));
}

#[tokio::test]
async fn a_running_press_takes_no_other_and_an_offer_waits_for_it() {
    let (desk, probe) = (Desk::default(), Probe::default());
    let (release, held) = oneshot::channel();
    probe.script().held = Some(held);
    let serial = desk.open(probe.panel());
    let running = tokio::spawn(desk.press(serial, go(), &clock()).unwrap().run());
    tokio::task::yield_now().await;
    assert_eq!(data(&desk, "/clock.json")["busy"], true);
    assert_eq!(data(&desk, "/review.json")["busy"], true);
    assert_eq!(refusal(&desk, serial, go()), PANEL_BUSY);
    let other = Probe::default();
    assert_eq!(desk.offer(other.panel()), Err(PANEL_BUSY));
    assert_eq!((other.closed(), probe.closed()), (1, 0));

    release.send(()).unwrap();
    assert_eq!(running.await.unwrap(), Ok(After::Stay));
    let shown = data(&desk, "/clock.json");
    assert_eq!(
        (&shown["serial"], &shown["busy"]),
        (&json!(serial + 1), &json!(false))
    );
    assert_eq!(probe.script().presses.len(), 1);
    assert!(desk.offer(Probe::default().panel()).is_ok());
    assert_eq!(probe.closed(), 1);
}

#[tokio::test]
async fn a_matter_that_waits_for_a_free_window_ends_no_other() {
    let (desk, probe) = (Desk::default(), Probe::default());
    let serial = desk.open_if_free(probe.panel()).unwrap();
    let late = Probe::default();
    assert_eq!(desk.open_if_free(late.panel()), Err("APPROVAL_WINDOW_BUSY"));
    assert_eq!((late.closed(), probe.closed()), (1, 0));
    assert_eq!(desk.shown().unwrap().0, serial);

    let (release, held) = oneshot::channel();
    probe.script().held = Some(held);
    let running = tokio::spawn(desk.press(serial, go(), &clock()).unwrap().run());
    tokio::task::yield_now().await;
    let late = Probe::default();
    assert_eq!(desk.open_if_free(late.panel()), Err("APPROVAL_WINDOW_BUSY"));
    release.send(()).unwrap();
    assert_eq!(running.await.unwrap(), Ok(After::Stay));
    assert_eq!((late.closed(), probe.closed()), (1, 0));

    desk.clear();
    assert!(desk.open_if_free(Probe::default().panel()).is_ok());
}

/// As if the page had had the form on show for so much longer.
fn wait(desk: &Desk, time: Duration) {
    let mut state = desk.lock();
    let seen = &mut state.open.as_mut().unwrap().seen;
    *seen = seen.and_then(|since| since.checked_sub(time));
}

fn is_marked(desk: &Desk) -> bool {
    let shown = data(desk, "/review.json");
    assert_eq!(shown["state"], "open");
    match shown.get("replaced") {
        None => false,
        Some(marked) => {
            assert_eq!(marked, true);
            true
        }
    }
}

#[tokio::test]
async fn a_form_that_takes_another_ones_place_says_so_and_takes_no_press_before_it_was_read() {
    let (desk, first, second) = (Desk::default(), Probe::default(), Probe::default());
    desk.open(first.panel());
    assert!(!is_marked(&desk));
    wait(&desk, READ);

    let serial = desk.offer(second.panel()).unwrap();
    // The owner typed this PIN for the first form.
    let pin = || press("go", &[("pin", "123456")], &[("read", true)]);
    let skip = || press("skip", &[], &[]);
    // However long ago it came: without the page nobody can have seen the second one.
    wait(&desk, READ);
    assert_eq!(refusal(&desk, serial, pin()), PANEL_TOO_SOON);
    assert_eq!(refusal(&desk, serial, skip()), PANEL_TOO_SOON);
    assert_eq!(refusal(&desk, serial - 1, skip()), PANEL_CHANGED);
    assert!(is_marked(&desk));
    assert_eq!(refusal(&desk, serial, pin()), PANEL_TOO_SOON);
    assert!(second.script().presses.is_empty() && first.script().presses.is_empty());

    wait(&desk, SECOND);
    let taken = desk.press(serial, go(), &clock()).unwrap();
    assert_eq!(taken.run().await, Ok(After::Stay));
    // What its own press led to is no surprise.
    assert!(!is_marked(&desk));
    let taken = desk.press(serial + 1, go(), &clock()).unwrap();
    assert_eq!(taken.run().await, Ok(After::Stay));
    assert_eq!(second.script().presses.len(), 2);
}

#[test]
fn a_form_stays_marked_when_it_changes_by_itself() {
    let (desk, probe) = (Desk::default(), Probe::default());
    desk.open(Probe::default().panel());
    desk.offer(probe.panel()).unwrap();
    let after = Probe::default();
    let mut rounds = desk.attend().unwrap();
    for next in [Next::Again, Next::Open(after.panel())] {
        assert!(is_marked(&desk));
        wait(&desk, SECOND);
        let (serial, _) = desk.shown().unwrap();
        probe.script().refreshed = Some(next);
        desk.hub_changed();
        assert_eq!(rounds.next(), Some(After::Stay));
        // The new form has to be read too.
        assert_eq!(refusal(&desk, serial + 1, go()), PANEL_TOO_SOON);
    }
    assert!(is_marked(&desk));
    assert!(after.script().presses.is_empty());

    // A change of its own marks no form.
    let probe = Probe::default();
    desk.clear();
    let serial = desk.open(probe.panel());
    probe.script().refreshed = Some(Next::Again);
    desk.hub_changed();
    assert_eq!(rounds.next(), Some(After::Stay));
    assert!(!is_marked(&desk));
    assert!(desk.press(serial + 1, go(), &clock()).is_ok());
}

#[test]
fn only_a_free_window_and_a_finished_form_that_was_read_give_an_unmarked_place() {
    let desk = Desk::default();
    let marked_after = |over, waiting, shown_for: Option<Duration>| {
        desk.clear();
        let before = Probe::default();
        before.script().over = over;
        before.script().waiting = waiting;
        desk.open(before.panel());
        if let Some(time) = shown_for {
            assert!(!is_marked(&desk));
            wait(&desk, time);
        }
        let serial = desk.offer(Probe::default().panel()).unwrap();
        // Only a marked form makes a press wait.
        let taken = desk.press(serial, go(), &clock());
        let marked = is_marked(&desk);
        assert_eq!(taken.err(), marked.then_some(PANEL_TOO_SOON));
        marked
    };
    let long = Some(READ);
    assert!(!marked_after(true, false, long));
    // An outcome that came a moment ago may not have been noticed yet.
    assert!(marked_after(true, false, Some(READ / 2)));
    assert!(marked_after(true, false, None));
    assert!(marked_after(true, true, long));
    assert!(marked_after(false, false, long));

    desk.clear();
    let serial = desk.open_if_free(Probe::default().panel()).unwrap();
    assert!(!is_marked(&desk));
    desk.close(serial).unwrap();
    desk.offer(Probe::default().panel()).unwrap();
    assert!(!is_marked(&desk));
}

#[test]
fn a_form_that_ended_by_itself_has_to_be_read_and_later_news_of_it_has_not() {
    let desk = Desk::default();
    let mut rounds = desk.attend().unwrap();
    for finished in [false, true] {
        desk.clear();
        let before = Probe::default();
        before.script().over = finished;
        desk.open(before.panel());
        assert!(!is_marked(&desk));
        wait(&desk, READ);

        before.script().over = true;
        before.script().refreshed = Some(Next::Again);
        desk.hub_changed();
        assert_eq!(rounds.next(), Some(After::Stay));
        assert!(desk.shown().unwrap().1.is_over());
        desk.offer(Probe::default().panel()).unwrap();
        // Somebody may just have been typing the PIN for what ended.
        assert_eq!(is_marked(&desk), !finished);
    }
}

#[tokio::test]
async fn a_window_that_goes_away_during_a_press_drops_the_answer() {
    type End = fn(&Desk, u64);
    let ends: [End; 4] = [
        |desk, _| {
            desk.clear();
        },
        |desk, serial| desk.close(serial).unwrap(),
        |desk, _| desk.leave(1),
        |desk, _| {
            desk.open(Probe::default().panel());
        },
    ];
    for (number, end) in ends.into_iter().enumerate() {
        let (desk, probe) = (Desk::default(), Probe::default());
        let (_release, held) = oneshot::channel();
        probe.script().held = Some(held);
        let after = Probe::default();
        probe.script().next = Some(Next::Open(after.panel()));
        desk.enter();
        let serial = desk.open(probe.panel());
        let running = tokio::spawn(desk.press(serial, go(), &clock()).unwrap().run());
        tokio::task::yield_now().await;
        end(&desk, serial);
        let shown = data(&desk, "/review.json");
        let ended = tokio::time::timeout(Duration::from_secs(5), running).await;
        assert_eq!(ended.unwrap().unwrap(), Err(PANEL_CLOSED), "{number}");
        assert_eq!(probe.closed(), 1, "{number}");
        assert_eq!(data(&desk, "/review.json"), shown, "{number}");
        let open = if number == 3 { "open" } else { "empty" };
        assert_eq!(shown["state"], open, "{number}");
    }
}

#[tokio::test]
async fn a_panel_that_leaves_the_window_is_closed_exactly_once() {
    let (desk, first, second) = (Desk::default(), Probe::default(), Probe::default());
    first.script().next = Some(Next::Open(second.panel()));
    let serial = desk.open(first.panel());
    let taken = desk.press(serial, go(), &clock()).unwrap();
    assert_eq!(taken.run().await, Ok(After::Stay));
    assert_eq!((first.closed(), second.closed()), (1, 0));
    let (serial, _) = desk.shown().unwrap();

    second.script().next = Some(Next::Close);
    let taken = desk.press(serial, go(), &clock()).unwrap();
    assert_eq!(taken.run().await, Ok(After::Close));
    assert_eq!((first.closed(), second.closed()), (1, 1));
    assert_eq!(data(&desk, "/review.json")["state"], "empty");

    let third = Probe::default();
    desk.open(third.panel());
    desk.open(Probe::default().panel());
    assert_eq!(third.closed(), 1);
}

#[tokio::test]
async fn a_press_that_is_dropped_or_breaks_ends_its_matter() {
    let (desk, probe) = (Desk::default(), Probe::default());
    let serial = desk.open(probe.panel());
    drop(desk.press(serial, go(), &clock()).unwrap());
    assert_eq!(probe.closed(), 1);
    assert_eq!(refusal(&desk, serial + 1, go()), PANEL_CLOSED);

    let probe = Probe::default();
    probe.script().panics = true;
    let serial = desk.open(probe.panel());
    let broken = tokio::spawn(desk.press(serial, go(), &clock()).unwrap().run());
    assert!(broken.await.unwrap_err().is_panic());
    assert_eq!(probe.closed(), 1);
    assert_eq!(data(&desk, "/review.json")["state"], "empty");
}

#[test]
fn only_the_form_on_show_can_be_closed_from_the_page() {
    let (desk, probe) = (Desk::default(), Probe::default());
    let serial = desk.open(probe.panel());
    assert_eq!(desk.close(serial - 1), Err(PANEL_CHANGED));
    assert_eq!(desk.close(serial + 1), Err(PANEL_CHANGED));
    assert_eq!(probe.closed(), 0);
    assert_eq!(desk.close(serial), Ok(()));
    assert_eq!(probe.closed(), 1);
    assert_eq!(desk.close(serial), Err(PANEL_CHANGED));
}

#[test]
fn the_end_of_an_earlier_window_does_not_count() {
    let (desk, probe) = (Desk::default(), Probe::default());
    assert!(!desk.has_window());
    let first = desk.enter();
    assert!(desk.leave_empty());
    assert!(!desk.has_window() && !desk.leave_empty());
    let second = desk.enter();
    desk.open(probe.panel());
    assert!(!desk.leave_empty());
    desk.leave(first);
    assert_eq!(probe.closed(), 0);
    assert!(desk.has_window());
    desk.leave(second);
    assert_eq!(probe.closed(), 1);
    assert!(!desk.has_window());
}

fn within(what: &str, holds: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !holds() {
        assert!(Instant::now() < deadline, "{what}");
        thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn a_waiting_panel_is_asked_again_and_others_only_after_the_hub_changed() {
    let desk = Desk::asking_every(Duration::from_millis(5));
    let probe = Probe::default();
    probe.script().waiting = true;
    desk.open(probe.panel());
    let rounds = desk.attend().unwrap();
    assert!(desk.attend().is_none());
    let attending = thread::spawn(move || rounds.collect::<Vec<_>>());
    within("a waiting panel is asked every time", || {
        probe.script().refreshes > 3
    });
    assert_eq!(data(&desk, "/review.json")["form"]["problem"], "form 1");

    {
        let mut script = probe.script();
        script.waiting = false;
        script.refreshed = Some(Next::Again);
    }
    within("the refresh draws a new form", || {
        data(&desk, "/review.json")["form"]["waiting"] == false
    });
    let quiet = probe.script().refreshes;
    thread::sleep(Duration::from_millis(60));
    assert_eq!(probe.script().refreshes, quiet);
    desk.hub_changed();
    within("a hub event asks it once", || {
        probe.script().refreshes == quiet + 1
    });

    probe.script().refreshed = Some(Next::Close);
    desk.hub_changed();
    assert_eq!(attending.join().unwrap().last(), Some(&After::Close));
    assert_eq!(probe.closed(), 1);
    // The next panel has rounds of its own.
    desk.open(Probe::default().panel());
    assert!(desk.attend().is_some());
}

#[tokio::test]
async fn a_hub_event_during_a_press_is_looked_at_after_it() {
    let (desk, probe) = (Desk::default(), Probe::default());
    let (release, held) = oneshot::channel();
    probe.script().held = Some(held);
    let serial = desk.open(probe.panel());
    let rounds = desk.attend().unwrap();
    let attending = thread::spawn(move || rounds.count());
    let running = tokio::spawn(desk.press(serial, go(), &clock()).unwrap().run());
    tokio::task::yield_now().await;
    desk.hub_changed();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(probe.script().refreshes, 0);
    release.send(()).unwrap();
    running.await.unwrap().unwrap();
    within("the event is looked at", || probe.script().refreshes == 1);
    desk.clear();
    attending.join().unwrap();
}

#[test]
fn a_refresh_that_breaks_ends_its_matter_and_the_next_one_is_attended() {
    let (desk, probe) = (Desk::default(), Probe::default());
    probe.script().panics = true;
    desk.open(probe.panel());
    desk.hub_changed();
    let rounds = desk.attend().unwrap();
    assert!(thread::spawn(move || rounds.count()).join().is_err());
    assert_eq!(probe.closed.load(Ordering::SeqCst), 1);
    assert_eq!(data(&desk, "/review.json")["state"], "empty");
    desk.open(Probe::default().panel());
    assert!(desk.attend().is_some());
}

#[test]
fn a_form_is_written_as_the_page_reads_it() {
    let form = Form {
        title: "Sample",
        blocks: vec![
            Block::Notice {
                tone: Tone::Danger,
                text: "<b>".into(),
            },
            Block::Code {
                label: "Compare",
                groups: vec!["ABCD".into(), "EFGH".into()],
            },
            Block::Secret {
                name: "pin",
                label: "PIN",
                hint: None,
                digits: true,
                max: 64,
            },
        ],
        problem: None,
        buttons: vec![Button {
            action: "go",
            label: "Go",
            style: Style::Main,
            enabled: true,
        }],
        waiting: false,
    };
    assert_eq!(
        serde_json::to_value(form).unwrap(),
        json!({
            "title": "Sample",
            "blocks": [
                {"kind": "notice", "tone": "danger", "text": "<b>"},
                {"kind": "code", "label": "Compare", "groups": ["ABCD", "EFGH"]},
                {"kind": "secret", "name": "pin", "label": "PIN", "digits": true, "max": 64}
            ],
            "buttons": [{"action": "go", "label": "Go", "style": "main", "enabled": true}],
            "waiting": false
        })
    );
}
