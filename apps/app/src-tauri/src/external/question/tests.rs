//! No address leaves these tests: the browser only writes down what it is given.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, atomic::AtomicBool, mpsc},
    time::Duration,
};

use serde_json::{Value, json};
use tokio::{task::JoinHandle, time::timeout};

use super::{Browser, OpenError, Outcome, ask};
use crate::{
    approval::panel::{Next, Panel, Press},
    external::{Destination, Purpose},
};

const LINK: &str = "https://a.example/b?c=d";

type Shown = Box<dyn Panel>;

/// The approval window, the system's browser and the place where only one question fits.
#[derive(Clone, Default)]
struct Desktop {
    busy: Arc<AtomicBool>,
    shown: Arc<Mutex<Vec<Shown>>>,
    given: Arc<Mutex<Vec<String>>>,
    answers: Arc<Mutex<VecDeque<Result<(), OpenError>>>>,
}

impl Desktop {
    fn answering(answers: impl IntoIterator<Item = Result<(), OpenError>>) -> Self {
        Self {
            answers: Arc::new(Mutex::new(answers.into_iter().collect())),
            ..Self::default()
        }
    }

    fn browser(&self) -> Browser {
        let (given, answers) = (self.given.clone(), self.answers.clone());
        Arc::new(move |address| {
            given.lock().unwrap().push(address.to_owned());
            answers.lock().unwrap().pop_front().unwrap()
        })
    }

    fn ask(&self, destination: Destination) -> JoinHandle<Outcome> {
        self.ask_with(destination, self.browser())
    }

    fn ask_with(&self, destination: Destination, browser: Browser) -> JoinHandle<Outcome> {
        let desktop = self.clone();
        tokio::spawn(async move {
            ask(&desktop.busy, destination, browser, |panel| {
                desktop.shown.lock().unwrap().push(panel);
                std::future::ready(Ok::<_, ()>(()))
            })
            .await
        })
    }

    async fn panel(&self) -> Shown {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Some(panel) = self.shown.lock().unwrap().pop() {
                    return panel;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("no question was shown")
    }

    fn given(&self) -> Vec<String> {
        self.given.lock().unwrap().clone()
    }
}

fn link(address: &str) -> Destination {
    Destination::link(address).unwrap()
}

fn press(action: &str) -> Press {
    Press {
        action: action.into(),
        ..Press::default()
    }
}

fn form(panel: &Shown) -> Value {
    serde_json::to_value(panel.form()).unwrap()
}

async fn answer(asking: JoinHandle<Outcome>) -> Outcome {
    timeout(Duration::from_secs(5), asking)
        .await
        .expect("the caller got no answer")
        .unwrap()
}

#[tokio::test]
async fn the_owner_sees_where_a_link_goes_before_exactly_that_is_opened() {
    let desktop = Desktop::answering([Ok(())]);
    let asking = desktop.ask(link("http://p\u{430}ypal.example:8080/b c?d=\"e\""));
    let mut panel = desktop.panel().await;
    let address = "http://xn--pypal-4ve.example:8080/b%20c?d=%22e%22";
    assert_eq!(
        form(&panel),
        json!({
            "title": "Open this address in your browser?",
            "blocks": [
                { "kind": "facts", "facts": [
                    { "label": "Site", "value": ["xn--pypal-4ve.example:8080"] },
                    { "label": "In its own letters", "value": ["p\u{430}ypal.example"] },
                ] },
                { "kind": "notice", "tone": "warning", "text": "This name mixes letters from different alphabets, a common way to imitate another site." },
                { "kind": "notice", "tone": "warning", "text": "This name has letters outside the English alphabet, so it can look like another site." },
                { "kind": "notice", "tone": "warning", "text": "This address uses an unusual port, 8080." },
                { "kind": "notice", "tone": "warning", "text": "This page is not encrypted, so others on the network can read or change it." },
                { "kind": "facts", "facts": [{ "label": "Full address", "value": [address] }] },
            ],
            "buttons": [
                { "action": "cancel", "label": "Cancel", "style": "plain", "enabled": true },
                { "action": "open", "label": "Open in browser", "style": "main", "enabled": true },
            ],
            "waiting": true,
        })
    );
    assert!(panel.refresh().is_none());
    for foreign in ["", "OPEN", "open ", "yes"] {
        assert!(matches!(panel.press(press(foreign)).await, Next::Again));
    }
    assert!(desktop.given().is_empty() && !asking.is_finished());
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(answer(asking).await, Outcome::Opened);
    // A second press of the same button finds nothing left to open.
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(desktop.given(), [address]);
}

#[tokio::test]
async fn the_apps_own_page_says_why_it_is_needed() {
    let desktop = Desktop::default();
    let consent = "https://accounts.google.com/o/oauth2/v2/auth?state=DYTEST";
    let asking = desktop.ask(Destination::own(Purpose::GoogleSignIn, consent).unwrap());
    let mut panel = desktop.panel().await;
    let form = form(&panel);
    assert_eq!(form["title"], "Continue in your browser?");
    assert_eq!(
        form["blocks"],
        json!([
            { "kind": "text", "text": Purpose::GoogleSignIn.reason() },
            { "kind": "facts", "facts": [{ "label": "Site", "value": ["accounts.google.com"] }] },
            { "kind": "facts", "facts": [{ "label": "Full address", "value": [consent] }] },
        ])
    );
    panel.closed();
    assert_eq!(answer(asking).await, Outcome::Declined);
}

#[tokio::test]
async fn cancelling_or_closing_the_window_opens_nothing() {
    let desktop = Desktop::default();
    let asking = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    assert!(matches!(panel.press(press("cancel")).await, Next::Close));
    assert_eq!(answer(asking).await, Outcome::Declined);
    assert!(matches!(panel.press(press("open")).await, Next::Close));

    let asking = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    panel.closed();
    assert_eq!(answer(asking).await, Outcome::Declined);
    assert!(matches!(panel.press(press("open")).await, Next::Close));

    let asking = desktop.ask(link(LINK));
    drop(desktop.panel().await);
    assert_eq!(answer(asking).await, Outcome::Declined);
    assert!(desktop.given().is_empty());
}

#[tokio::test]
async fn a_second_question_is_refused_and_leaves_the_first_alone() {
    let desktop = Desktop::answering([Ok(()), Ok(())]);
    let first = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    let second = desktop.ask(link("https://evil.example/"));
    assert_eq!(
        answer(second).await,
        Outcome::Unavailable("EXTERNAL_QUESTION_OPEN")
    );
    assert!(desktop.shown.lock().unwrap().is_empty());
    assert!(panel.refresh().is_none() && !first.is_finished());
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(answer(first).await, Outcome::Opened);

    let third = desktop.ask(link("https://b.example/"));
    let mut panel = desktop.panel().await;
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(answer(third).await, Outcome::Opened);
    assert_eq!(desktop.given(), [LINK, "https://b.example/"]);
}

#[tokio::test]
async fn a_missing_browser_is_said_and_the_address_stays_to_be_copied() {
    let desktop = Desktop::answering([Err(OpenError::NoBrowser), Err(OpenError::Failed), Ok(())]);
    let asking = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    let mut problems = Vec::new();
    for _ in 0..2 {
        assert!(matches!(panel.press(press("open")).await, Next::Again));
        let form = form(&panel);
        problems.push(form["problem"].as_str().unwrap().to_owned());
        let blocks = form["blocks"].as_array().unwrap();
        assert!(
            blocks[1]["text"]
                .as_str()
                .unwrap()
                .contains("copy the full address")
        );
        assert_eq!(blocks[2]["facts"][0]["value"], json!([LINK]));
        assert_eq!(form["buttons"][0]["action"], "cancel");
        assert_eq!(form["buttons"][1]["label"], "Try again");
        assert!(panel.refresh().is_none() && !asking.is_finished());
    }
    assert!(problems[0].contains("no program for web pages") && problems[0] != problems[1]);
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(answer(asking).await, Outcome::Opened);
    assert_eq!(desktop.given(), [LINK; 3]);
}

#[tokio::test]
async fn an_address_too_long_for_the_system_can_only_be_copied() {
    let desktop = Desktop::answering([Err(OpenError::TooLong)]);
    let asking = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    assert!(matches!(panel.press(press("open")).await, Next::Again));
    let form = form(&panel);
    assert!(form["problem"].as_str().unwrap().contains("too long"));
    let advice = form["blocks"][1]["text"].as_str().unwrap();
    assert!(advice.contains("copy the full address"));
    assert_eq!(form["blocks"][2]["facts"][0]["value"], json!([LINK]));
    assert_eq!(
        form["buttons"],
        json!([{ "action": "cancel", "label": "Close", "style": "plain", "enabled": true }])
    );
    assert!(panel.refresh().is_none() && !asking.is_finished());
    assert!(matches!(panel.press(press("cancel")).await, Next::Close));
    let code = Outcome::Unavailable("EXTERNAL_ADDRESS_TOO_LONG");
    assert_eq!(answer(asking).await, code);
}

#[tokio::test]
async fn giving_up_after_a_failure_tells_the_caller_why() {
    for (failure, code) in [
        (OpenError::NoBrowser, "EXTERNAL_BROWSER_MISSING"),
        (OpenError::TooLong, "EXTERNAL_ADDRESS_TOO_LONG"),
        (OpenError::Failed, "EXTERNAL_OPEN_FAILED"),
    ] {
        for close in [false, true] {
            let desktop = Desktop::answering([Err(failure)]);
            let asking = desktop.ask(link(LINK));
            let mut panel = desktop.panel().await;
            assert!(matches!(panel.press(press("open")).await, Next::Again));
            if close {
                panel.closed();
            } else {
                assert!(matches!(panel.press(press("cancel")).await, Next::Close));
            }
            assert_eq!(answer(asking).await, Outcome::Unavailable(code));
        }
    }
}

#[tokio::test]
async fn calling_it_off_in_the_systems_own_window_counts_as_no() {
    let desktop = Desktop::answering([Err(OpenError::Cancelled)]);
    let asking = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(answer(asking).await, Outcome::Declined);
}

#[tokio::test]
async fn the_question_goes_away_with_its_caller() {
    let desktop = Desktop::answering([Ok(())]);
    let asking = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    asking.abort();
    assert!(asking.await.unwrap_err().is_cancelled());
    assert!(matches!(panel.refresh(), Some(Next::Close)));
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert!(desktop.given().is_empty());

    let next = desktop.ask(link(LINK));
    let mut panel = desktop.panel().await;
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(answer(next).await, Outcome::Opened);
}

#[tokio::test]
async fn an_address_that_is_on_its_way_is_reported_even_when_the_window_closes() {
    let desktop = Desktop::default();
    let (release, released) = mpsc::channel();
    let released = Mutex::new(released);
    let given = desktop.given.clone();
    let browser: Browser = Arc::new(move |address| {
        given.lock().unwrap().push(address.to_owned());
        released.lock().unwrap().recv().unwrap()
    });
    for (result, outcome) in [
        (Ok(()), Outcome::Opened),
        (
            Err(OpenError::NoBrowser),
            Outcome::Unavailable("EXTERNAL_BROWSER_MISSING"),
        ),
    ] {
        let asking = desktop.ask_with(link(LINK), browser.clone());
        let mut panel = desktop.panel().await;
        let pressed = timeout(Duration::from_millis(50), panel.press(press("open"))).await;
        assert!(pressed.is_err() && !asking.is_finished());
        // Neither another press nor another question sends it out again meanwhile.
        let again = timeout(Duration::from_secs(5), panel.press(press("open"))).await;
        assert!(matches!(again, Ok(Next::Close)));
        let second = desktop.ask_with(link(LINK), browser.clone());
        assert_eq!(answer(second).await, Outcome::BUSY);
        panel.closed();
        drop(panel);
        release.send(result).unwrap();
        assert_eq!(answer(asking).await, outcome);
    }
    assert_eq!(desktop.given(), [LINK; 2]);
}

#[tokio::test]
async fn a_browser_call_that_breaks_off_is_a_failure() {
    let desktop = Desktop::default();
    let asking = desktop.ask_with(link(LINK), Arc::new(|_| panic!("synthetic break")));
    let mut panel = desktop.panel().await;
    assert!(matches!(panel.press(press("open")).await, Next::Close));
    assert_eq!(
        answer(asking).await,
        Outcome::Unavailable("EXTERNAL_OPEN_FAILED")
    );
}

#[tokio::test]
async fn without_a_window_nothing_is_asked_or_opened() {
    let desktop = Desktop::default();
    let answer = ask(&desktop.busy, link(LINK), desktop.browser(), |_| {
        std::future::ready(Err(()))
    })
    .await;
    assert_eq!(answer, Outcome::Unavailable("EXTERNAL_WINDOW_UNAVAILABLE"));
    assert!(desktop.given().is_empty());
    let asking = desktop.ask(link(LINK));
    desktop.panel().await.closed();
    assert_eq!(asking.await.unwrap(), Outcome::Declined);
}
