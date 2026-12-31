use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

use super::flow::{Effect, Event, Flow, List, Page};
use super::page::html;
use super::site::{Choice, Go, LABEL, Site};
use super::{Quit, QuitScreen};
use crate::shutdown::{DRAIN, Ending, SESSION_DRAIN, tests::power};
use crate::tray::hub::{HUB_UNAVAILABLE, HubState};
use crate::tray::tests::{FakeHub, NoHub, answer, item, summary};

const WAIT: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(200);

/// The effects in short: `read 1`, `ask 2`, `ask 4 changed`, `stopping 5`, `stop 10`, ...
fn brief(effects: Vec<Effect>) -> Vec<String> {
    effects
        .into_iter()
        .map(|effect| match effect {
            Effect::Read(read) => format!("read {read}"),
            Effect::Show {
                page,
                content: Page::Ask(List { changed, .. }),
            } => format!("ask {page}{}", if changed { " changed" } else { "" }),
            Effect::Show {
                page,
                content: Page::Stopping,
            } => format!("stopping {page}"),
            Effect::Focus => "focus".into(),
            Effect::Close => "close".into(),
            Effect::Stop(drain) => format!("stop {}", drain.as_secs()),
            Effect::Exit(certain) => format!("exit {certain}"),
            Effect::Restart => "restart".into(),
        })
        .collect()
}

fn read(read: u64, answer: Option<&Value>) -> Event {
    Event::Read {
        read,
        summary: answer.map(summary),
    }
}

/// A flow that shows page 2 with this list.
fn asking(list: Option<&Value>) -> Flow {
    let mut flow = Flow::default();
    assert_eq!(brief(flow.on(Event::Asked { hub_here: true })), ["read 1"]);
    assert_eq!(brief(flow.on(read(1, list))), ["ask 2"]);
    flow
}

#[test]
fn quit_anyway_on_an_unchanged_list_stops_the_hub_and_then_the_app() {
    let list = answer('a', &[item(0)], 1, 0);
    let mut flow = asking(Some(&list));
    assert_eq!(brief(flow.on(Event::Confirmed { page: 2 })), ["read 3"]);
    assert_eq!(
        brief(flow.on(read(3, Some(&list)))),
        ["stopping 4", "stop 10"]
    );
    for late in [
        Event::Kept,
        Event::Asked { hub_here: true },
        Event::Confirmed { page: 4 },
        Event::Ends(SESSION_DRAIN),
        read(3, None),
    ] {
        assert!(brief(flow.on(late)).is_empty(), "the stop can't be undone");
    }
    assert_eq!(brief(flow.on(Event::Stopped(true))), ["exit true"]);
    assert!(flow.on(Event::Asked { hub_here: true }).is_empty());
}

#[test]
fn keep_running_leaves_the_hub_alone_and_quit_can_be_asked_again() {
    let list = answer('a', &[item(0)], 1, 0);
    let mut flow = asking(Some(&list));
    assert_eq!(brief(flow.on(Event::Kept)), ["close"]);
    assert!(flow.on(Event::Kept).is_empty(), "the closed window");
    assert!(
        flow.on(Event::Confirmed { page: 2 }).is_empty(),
        "a button pressed too late"
    );
    assert_eq!(brief(flow.on(Event::Asked { hub_here: true })), ["read 3"]);
    assert_eq!(brief(flow.on(read(3, Some(&list)))), ["ask 4"]);
}

#[test]
fn keep_running_wins_over_a_check_that_is_still_reading() {
    let list = answer('a', &[item(0)], 1, 0);
    let mut flow = asking(Some(&list));
    assert_eq!(brief(flow.on(Event::Confirmed { page: 2 })), ["read 3"]);
    assert_eq!(brief(flow.on(Event::Kept)), ["close"]);
    assert!(flow.on(read(3, Some(&list))).is_empty(), "a late answer");
}

#[test]
fn a_changed_list_is_shown_again_and_needs_a_new_choice() {
    let (first, second) = (
        answer('a', &[item(0)], 1, 0),
        answer('b', &[item(0), item(1)], 2, 0),
    );
    for (shown, now) in [
        (Some(&first), Some(&second)),
        (Some(&first), None),
        (None, Some(&first)),
    ] {
        let mut flow = asking(shown);
        assert_eq!(brief(flow.on(Event::Confirmed { page: 2 })), ["read 3"]);
        assert_eq!(brief(flow.on(read(3, now))), ["ask 4 changed"]);
        assert!(
            flow.on(Event::Confirmed { page: 2 }).is_empty(),
            "the choice on the older list"
        );
        assert_eq!(brief(flow.on(Event::Confirmed { page: 4 })), ["read 5"]);
        assert_eq!(brief(flow.on(read(5, now))), ["stopping 6", "stop 10"]);
    }
}

#[test]
fn an_unreadable_list_never_quits_by_itself_but_does_not_trap_the_user() {
    let mut flow = asking(None);
    assert_eq!(brief(flow.on(Event::Confirmed { page: 2 })), ["read 3"]);
    assert_eq!(brief(flow.on(read(3, None))), ["stopping 4", "stop 10"]);
}

#[test]
fn asking_twice_brings_the_window_forward() {
    let mut flow = Flow::default();
    assert_eq!(brief(flow.on(Event::Asked { hub_here: true })), ["read 1"]);
    assert!(flow.on(Event::Asked { hub_here: true }).is_empty());
    assert_eq!(brief(flow.on(read(1, None))), ["ask 2"]);
    assert_eq!(brief(flow.on(Event::Asked { hub_here: true })), ["focus"]);
    assert_eq!(brief(flow.on(Event::Confirmed { page: 2 })), ["read 3"]);
    assert_eq!(brief(flow.on(Event::Asked { hub_here: true })), ["focus"]);
}

#[test]
fn without_a_hub_here_or_with_nobody_to_ask_the_app_just_ends() {
    let mut flow = Flow::default();
    assert_eq!(
        brief(flow.on(Event::Asked { hub_here: false })),
        ["stop 10"]
    );
    assert_eq!(brief(flow.on(Event::Stopped(true))), ["exit true"]);

    let list = answer('a', &[item(0)], 1, 0);
    let opening = || {
        let mut flow = Flow::default();
        flow.on(Event::Asked { hub_here: true });
        flow
    };
    let checking = || {
        let mut flow = asking(Some(&list));
        flow.on(Event::Confirmed { page: 2 });
        flow
    };
    for mut flow in [Flow::default(), opening(), asking(Some(&list)), checking()] {
        assert_eq!(brief(flow.on(Event::Ends(SESSION_DRAIN))), ["stop 4"]);
        assert_eq!(brief(flow.on(Event::Stopped(false))), ["exit false"]);
    }
}

#[test]
fn replaced_files_stop_the_hub_and_start_the_app_again_once() {
    for certain in [true, false] {
        let mut flow = Flow::default();
        assert_eq!(brief(flow.on(Event::Replaced)), ["stop 10"]);
        for late in [
            Event::Replaced,
            Event::Asked { hub_here: true },
            Event::Kept,
        ] {
            assert!(flow.on(late).is_empty());
        }
        assert_eq!(brief(flow.on(Event::Stopped(certain))), ["restart"]);
        assert!(flow.on(Event::Replaced).is_empty());
    }
}

#[test]
fn an_answer_about_quit_and_an_end_from_outside_come_before_a_restart() {
    let list = answer('a', &[item(0)], 1, 0);
    let mut flow = Flow::default();
    assert_eq!(brief(flow.on(Event::Asked { hub_here: true })), ["read 1"]);
    assert!(flow.on(Event::Replaced).is_empty());
    assert_eq!(brief(flow.on(read(1, Some(&list)))), ["ask 2"]);
    assert!(flow.on(Event::Replaced).is_empty());
    assert_eq!(brief(flow.on(Event::Confirmed { page: 2 })), ["read 3"]);
    assert!(flow.on(Event::Replaced).is_empty());
    assert_eq!(brief(flow.on(Event::Kept)), ["close"]);
    assert_eq!(brief(flow.on(Event::Replaced)), ["stop 10"]);
    assert!(flow.on(Event::Ends(SESSION_DRAIN)).is_empty());
    assert!(flow.on(Event::Replaced).is_empty());
    assert_eq!(brief(flow.on(Event::Stopped(true))), ["exit true"]);
}

fn ask_page(answer: Option<&Value>, changed: bool) -> String {
    html(
        7,
        &Page::Ask(List {
            summary: answer.map(summary),
            changed,
        }),
    )
}

#[test]
fn the_page_lists_the_next_sends_with_keep_running_as_the_default() {
    let mut second = item(1);
    second["moreRecipients"] = json!(3);
    second["alias"] = json!("home");
    let page = ask_page(Some(&answer('a', &[item(0), second], 2, 0)), false);
    for part in [
        "<p>2 scheduled sends can't go out while DraftYak is closed.</p>",
        "<td>2026-10-18 13:00 <small>America/Chicago</small></td><td>work</td>\
         <td><bdi>person0@example.test</bdi></td>",
        "<td>home</td><td><bdi>person1@example.test</bdi> and 3 more</td>",
        "it needs your approval again.",
        "<form id=\"keep\" action=\"/keep\"><button autofocus>Keep running</button></form>",
        "<form action=\"/quit/7\"><button>Quit anyway</button></form>",
    ] {
        assert!(page.contains(part), "{part} in {page}");
    }
    assert_eq!(page.matches("autofocus").count(), 1);
    assert!(!page.contains("role=\"alert\""));
    assert!(!page.contains("after these"));
    assert!(page.trim_end().ends_with("</html>"));
}

#[test]
fn the_page_says_when_it_shows_only_part_of_the_list_a_changed_one_or_none() {
    let items: Vec<_> = (0..5).map(item).collect();
    let page = ask_page(Some(&answer('a', &items, 12, 0)), true);
    assert_eq!(page.matches("<bdi>").count(), 5);
    assert!(page.contains("<p>and 7 more after these</p>"));
    assert!(page.contains("role=\"alert\""));
    let empty = ask_page(Some(&answer('a', &[], 0, 0)), false);
    assert!(empty.contains("Nothing is scheduled."));
    assert!(!empty.contains("<table>"));
    let unknown = ask_page(None, false);
    assert!(unknown.contains("can't read your scheduled sends"));
    for page in [page, empty, unknown] {
        assert!(page.contains("Keep running") && page.contains("Quit anyway"));
        // The hub counts such a message as no scheduled one.
        assert!(page.contains(
            "<p>A message you approved a moment ago may not have gone out yet. If DraftYak is \
             still closed 15 minutes after your approval, that message needs your approval \
             again.</p>"
        ));
    }
    let stopping = html(8, &Page::Stopping);
    assert!(!stopping.contains("<button"), "nothing left to choose");
}

#[test]
fn a_recipient_cannot_add_markup_to_the_page() {
    let mut sly = item(0);
    sly["destination"] = json!("\"'><script src=//x></script>&<!-- content -->");
    sly["schedule"]["localWallTime"] = json!("2026-10-18T12:00-05:00");
    let page = ask_page(Some(&answer('a', &[sly], 1, 0)), false);
    assert!(page.contains(
        "<bdi>&quot;&#39;&gt;&lt;script src=//x&gt;&lt;/script&gt;&amp;&lt;!-- content --&gt;</bdi>"
    ));
    assert!(page.contains("approved as 2026-10-18 12:00"));
    assert_eq!(page.matches("<script").count(), 1, "only the page's own");
}

const SHOWN: &str = if cfg!(windows) {
    "https://quit.localhost"
} else {
    "quit://localhost"
};

#[test]
fn the_window_can_only_go_to_its_page_and_its_buttons() {
    let site = Site::default();
    let at = |path: &str| site.go(&format!("{SHOWN}{path}"));
    assert_eq!(at("/page/2"), Go::Refuse, "before the first page");
    assert_eq!(site.show(2, &Page::Stopping), format!("{SHOWN}/page/2"));
    assert_eq!(at("/page/2"), Go::Load);
    site.show(4, &Page::Stopping);
    assert_eq!(at("/page/4"), Go::Load);
    assert_eq!(at("/page/2"), Go::Refuse, "an earlier page");
    for form in ["", "?"] {
        assert_eq!(at(&format!("/keep{form}")), Go::Choose(Choice::Keep));
        assert_eq!(
            at(&format!("/quit/12{form}")),
            Go::Choose(Choice::QuitAnyway { page: 12 })
        );
    }
    for path in [
        "",
        "/",
        "/quit.css",
        "/keep/",
        "/keep?x=1",
        "/keep??",
        "/keep#x",
        "/quit",
        "/quit/",
        "/quit/-1",
        "/quit/+1",
        "/quit/01",
        "/quit/1/",
        "/quit/1 ",
        "/quit/99999999999999999999",
        "/page/4?",
        "/page/4#x",
        ":81/keep",
        ".example.test/keep",
    ] {
        assert_eq!(at(path), Go::Refuse, "{path}");
    }
    for address in [
        "http://quit.localhost/keep",
        "https://quit.localhost.example.test/keep",
        "https://user@quit.localhost/keep",
        "quit://elsewhere/keep",
        "https://tauri.localhost/index.html",
        "about:blank",
    ] {
        assert_eq!(site.go(address), Go::Refuse, "{address}");
    }
}

#[test]
fn only_the_quit_window_can_load_the_page_it_shows_now() {
    const NONE: [&[u8]; 0] = [];
    let site = Site::default();
    let get = |address: &str| site.answer(LABEL, "GET", address, NONE.into_iter());
    assert_eq!(get("quit://localhost/page/2").status, 404);
    site.show(2, &Page::Stopping);
    let page = get("quit://localhost/page/2");
    assert_eq!((page.status, page.kind), (200, "text/html; charset=utf-8"));
    assert_eq!(*page.body, *html(2, &Page::Stopping).as_bytes());
    for (file, kind) in [
        ("quit.css", "text/css; charset=utf-8"),
        ("quit.js", "text/javascript; charset=utf-8"),
    ] {
        let answer = get(&format!("quit://localhost/{file}"));
        assert_eq!((answer.status, answer.kind), (200, kind));
        let text = String::from_utf8(answer.body.into_owned()).unwrap();
        assert!(!text.contains("innerHTML") && !text.contains("url("));
    }
    for address in [
        "quit://localhost/",
        "quit://localhost/page/1",
        "quit://localhost/page/02",
        "quit://localhost/page/2?x",
        "quit://localhost/quit.css?x",
        "quit://localhost/keep",
        "quit://localhost/index.html",
        "quit://elsewhere/page/2",
        "approval://localhost/page/2",
    ] {
        assert_eq!(get(address).status, 404, "{address}");
    }

    let address = "quit://localhost/page/2";
    for label in ["main", "approval", "", "Quit"] {
        let refused = site.answer(label, "GET", address, NONE.into_iter());
        assert_eq!((refused.status, &*refused.body), (403, &b"FORBIDDEN"[..]));
    }
    for method in ["POST", "HEAD", "get"] {
        assert_eq!(
            site.answer(LABEL, method, address, NONE.into_iter()).status,
            405
        );
    }
    let from = |origins: &[&'static [u8]]| {
        site.answer(LABEL, "GET", address, origins.iter().copied())
            .status
    };
    let own = SHOWN.as_bytes();
    assert_eq!(from(&[own]), 200);
    assert_eq!(from(&[b"null"]), 403);
    assert_eq!(from(&[own, b"https://tauri.localhost"]), 403);
}

#[derive(Debug, PartialEq)]
enum Did {
    Show(u64, &'static str),
    Focus,
    Close,
    Exit(bool),
    Restart,
}

struct Screen {
    did: Sender<Did>,
    broken: Arc<Mutex<bool>>,
}

impl QuitScreen for Screen {
    fn show(&mut self, page: u64, content: &Page) -> bool {
        let name = match content {
            Page::Ask(_) => "ask",
            Page::Stopping => "stopping",
        };
        let _ = self.did.send(Did::Show(page, name));
        !*self.broken.lock().unwrap()
    }

    fn focus(&mut self) {
        let _ = self.did.send(Did::Focus);
    }

    fn close(&mut self) {
        let _ = self.did.send(Did::Close);
    }

    fn exit(&mut self, certain: bool) {
        let _ = self.did.send(Did::Exit(certain));
    }

    fn restart(&mut self) {
        let _ = self.did.send(Did::Restart);
    }
}

fn started(hub: Arc<FakeHub>) -> (Quit, Receiver<Did>, Arc<Mutex<bool>>) {
    let (did, screen) = mpsc::channel();
    let broken = Arc::new(Mutex::new(false));
    let (power, _) = power();
    let ending = Arc::new(Ending::new(hub.clone(), power));
    let fake = Screen {
        did,
        broken: broken.clone(),
    };
    let quit = Quit::start(hub, ending, Box::new(fake)).unwrap();
    (quit, screen, broken)
}

#[test]
fn cancelling_leaves_the_hub_running_and_quitting_stops_it_once() {
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let (quit, screen, _) = started(hub.clone());
    let next = || screen.recv_timeout(WAIT).unwrap();
    assert!(quit.guards());
    quit.ask();
    assert_eq!(next(), Did::Show(2, "ask"));
    quit.choose(Choice::Keep);
    assert_eq!(next(), Did::Close);
    assert_eq!(*hub.calls.lock().unwrap(), ["summary"]);

    quit.ask();
    assert_eq!(next(), Did::Show(4, "ask"));
    quit.choose(Choice::QuitAnyway { page: 4 });
    assert_eq!(next(), Did::Show(6, "stopping"));
    assert_eq!(next(), Did::Exit(true));
    let calls = hub.calls.lock().unwrap();
    assert_eq!(*calls, ["summary", "summary", "summary", "stop 10"]);
}

#[test]
fn a_window_that_cannot_open_keeps_the_hub_running() {
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let (quit, screen, broken) = started(hub.clone());
    *broken.lock().unwrap() = true;
    quit.ask();
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Show(2, "ask")));
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Close));
    assert!(screen.recv_timeout(QUIET).is_err());
    *broken.lock().unwrap() = false;
    quit.ask();
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Show(4, "ask")));
}

#[test]
fn a_broken_answer_is_shown_as_unknown_and_the_end_of_the_session_does_not_wait() {
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    *hub.summary.lock().unwrap() = Err(HUB_UNAVAILABLE);
    let (quit, screen, _) = started(hub.clone());
    quit.ask();
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Show(2, "ask")));
    quit.end(SESSION_DRAIN);
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Exit(true)));
    assert_eq!(hub.calls.lock().unwrap().last().unwrap(), "stop 4");
}

#[test]
fn an_app_that_starts_again_lets_its_hub_finish_once_and_asks_nobody() {
    let hub = FakeHub::new(&answer('a', &[item(0)], 1, 0));
    let (quit, screen, _) = started(hub.clone());
    quit.restart();
    quit.restart();
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Restart));
    quit.restart();
    assert!(screen.recv_timeout(QUIET).is_err());
    assert_eq!(*hub.calls.lock().unwrap(), ["stop 10"]);

    // An installer that comes only now still keeps the app from starting again.
    assert!(!quit.stays_closed());
    quit.end(DRAIN);
    assert!(quit.stays_closed());
}

#[test]
fn only_an_app_that_runs_the_hub_guards_quit() {
    let hub = FakeHub::new(&answer('a', &[], 0, 0));
    let (quit, screen, _) = started(hub.clone());
    for (state, guards) in [
        (HubState::Starting, true),
        (HubState::Opening, true),
        (HubState::Running, true),
        (HubState::Stopped, true),
        (HubState::Elsewhere, false),
    ] {
        *hub.state.lock().unwrap() = state;
        assert_eq!(quit.guards(), guards);
    }
    quit.ask();
    assert_eq!(screen.recv_timeout(WAIT), Ok(Did::Exit(true)));
    let (power, _) = power();
    assert!(Ending::new(Arc::new(NoHub), power).run(DRAIN).is_ok());
}
