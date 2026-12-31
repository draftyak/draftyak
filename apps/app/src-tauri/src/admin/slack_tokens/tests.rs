//! Real device keys against a hub that plays one Slack connection. It takes the tokens as the
//! contract says and keeps what it got, so that each test can count it.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use draftyak_protocol::{
    jcs,
    slack_connect::{check_route_request_bytes, check_route_response_bytes},
};
use draftyak_transport::{
    device_request::DeviceStatus,
    key_store::testing::TestStore,
    statements::{PreparedStatement, SignedStatement},
};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::{APP, SEND, SlackTokens, USER};
use crate::{
    admin::panel::{
        CLOSE, Timer,
        tests::{actions, dump, fields, timer, twice, words},
    },
    approval::{
        admin_confirm::{Answer, Approver, Failure, Names, tests::FakeHub},
        desk::{After, Desk},
        panel::{Form, Next, Panel, Press},
        time::Clock,
    },
    transport_adapter::{
        HubClient,
        tests::{DEVICE, PROFILE, hub::HubKey, opened, paired},
    },
};

const FLOW: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
const USER_TOKEN: &str = "xoxp-DYTEST-user-1";
const APP_TOKEN: &str = "xapp-DYTEST-app-1";

enum Reply {
    Flow(Value),
    /// The answer comes when the test sends it.
    Late(oneshot::Receiver<Value>),
    Fails(Failure),
}

#[derive(Default)]
struct Connection {
    replies: VecDeque<Reply>,
    received: Vec<Value>,
}

#[derive(Clone)]
struct SlackHub {
    hub: FakeHub,
    connection: Arc<Mutex<Connection>>,
}

impl SlackHub {
    async fn new(replies: impl IntoIterator<Item = Reply>) -> Self {
        let connection = Connection {
            replies: replies.into_iter().collect(),
            ..Connection::default()
        };
        Self {
            hub: FakeHub::new().await,
            connection: Arc::new(Mutex::new(connection)),
        }
    }

    fn connection(&self) -> MutexGuard<'_, Connection> {
        self.connection.lock().unwrap()
    }

    /// How often the tokens arrived.
    fn received(&self) -> usize {
        self.connection().received.len()
    }

    async fn form(&self) -> SlackTokens {
        SlackTokens::open(Arc::new(self.clone()), timer(&self.hub), FLOW.to_owned())
            .await
            .unwrap()
    }
}

impl Approver for SlackHub {
    fn names(&self) -> Result<Names, Failure> {
        self.hub.names()
    }

    fn device_status(&self) -> Answer<'_, DeviceStatus> {
        self.hub.device_status()
    }

    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>> {
        Box::pin(async move {
            assert_eq!((route, id), ("tokens", None));
            let body = body.unwrap();
            assert!(check_route_request_bytes(route, body));
            let reply = {
                let mut connection = self.connection();
                connection.received.push(jcs::parse_strict(body).unwrap());
                connection.replies.pop_front().expect("no more tokens")
            };
            let flow = match reply {
                Reply::Flow(flow) => flow,
                Reply::Late(flow) => flow.await.unwrap(),
                Reply::Fails(failure) => return Err(failure),
            };
            let bytes = flow.to_string().into_bytes();
            assert!(check_route_response_bytes(route, &bytes));
            Ok(Zeroizing::new(bytes))
        })
    }

    fn sign(&self, _: &PreparedStatement) -> Result<SignedStatement, Failure> {
        panic!("tokens are not signed");
    }
}

fn awaiting(user: &str, app: &str) -> Reply {
    Reply::Flow(json!({
        "id": FLOW, "phase": "awaiting-tokens", "reason": null,
        "check": {"userToken": user, "appToken": app},
    }))
}

fn review() -> Value {
    json!({
        "id": FLOW, "phase": "review", "reason": null,
        "check": {"userToken": "ok", "appToken": "ok"},
    })
}

fn failed(reason: &str) -> Reply {
    Reply::Flow(json!({"id": FLOW, "phase": "failed", "reason": reason, "check": null}))
}

fn fails(code: &'static str, may_have_applied: bool) -> Reply {
    Reply::Fails(Failure {
        code,
        may_have_applied,
    })
}

fn tokens(user: &str, app: &str) -> Press {
    let mut press = Press {
        action: SEND.to_owned(),
        ..Press::default()
    };
    for (name, value) in [(USER, user), (APP, app)] {
        let value = Zeroizing::new(value.to_owned());
        press.typed.insert(name.to_owned(), value);
    }
    press
}

async fn send(panel: &mut SlackTokens) -> Form {
    let next = panel.press(tokens(USER_TOKEN, APP_TOKEN)).await;
    assert!(matches!(next, Next::Again));
    panel.form()
}

/// No part of a token may be in anything that is shown, printed or kept.
#[track_caller]
fn assert_hidden(text: &str) {
    for part in ["DYTEST", USER_TOKEN, APP_TOKEN] {
        assert!(!text.contains(part), "{text}");
    }
}

/// The form as it opens, after a refused token, and while the hub may still be checking.
#[cfg(feature = "desktop-tests")]
pub(crate) async fn examples() -> [(&'static str, Box<dyn Panel>); 3] {
    let opened = SlackHub::new([]).await.form().await;
    let refused = [awaiting("wrong-permissions", "ok")];
    let mut refused = SlackHub::new(refused).await.form().await;
    send(&mut refused).await;
    let lost = [fails("HUB_TIMED_OUT", true)];
    let mut waits = SlackHub::new(lost).await.form().await;
    send(&mut waits).await;
    [
        ("slackTokens", Box::new(opened)),
        ("slackRefused", Box::new(refused)),
        ("slackWaits", Box::new(waits)),
    ]
}

fn is_entering(form: &Form) -> bool {
    fields(form) == [USER, APP] && actions(form) == [SEND, CLOSE] && !form.waiting
}

#[tokio::test]
async fn the_form_says_where_each_token_is_and_what_it_looks_like() {
    let hub = SlackHub::new([]).await;
    let form = hub.form().await.form();
    assert_eq!(form.title, "Enter Slack's two tokens");
    assert!(is_entering(&form) && form.problem.is_none());
    let text = words(&form);
    for said in [
        "api.slack.com/apps",
        "OAuth & Permissions",
        "It starts with xoxp-.",
        "Basic Information",
        "It starts with xapp-.",
        "connections:write",
        "stores them encrypted once you confirm the account",
    ] {
        assert!(text.contains(said), "{said}: {text}");
    }
    let blocks = serde_json::to_value(&form.blocks).unwrap();
    let hidden = blocks.as_array().unwrap().iter();
    for field in hidden.filter(|block| block["kind"] == "secret") {
        assert_eq!(
            (&field["digits"], &field["max"]),
            (&json!(false), &json!(1029))
        );
    }
}

#[tokio::test]
async fn both_tokens_reach_the_hub_once_and_as_they_were_entered() {
    let hub = SlackHub::new([Reply::Flow(review())]).await;
    let mut panel = hub.form().await;
    let done = send(&mut panel).await;
    assert!(words(&done).contains("Slack confirmed both tokens. Nothing is connected yet"));
    assert_eq!((actions(&done), done.waiting), (vec![CLOSE], false));
    assert_hidden(&words(&done));
    assert_eq!(
        hub.connection().received,
        [json!({"flowId": FLOW, "userToken": USER_TOKEN, "appToken": APP_TOKEN})]
    );
    send(&mut panel).await;
    assert_eq!(hub.received(), 1, "a finished form sends nothing");
}

#[tokio::test]
async fn the_longest_tokens_with_every_escape_fit() {
    let hub = SlackHub::new([Reply::Flow(review())]).await;
    let mut panel = hub.form().await;
    let (user, app) = (
        format!("xoxp-{}", "\"\\".repeat(512)),
        format!("xapp-{}", "\\\"".repeat(512)),
    );
    panel.press(tokens(&user, &app)).await;
    let received = hub.connection().received[0].clone();
    assert_eq!(
        (&received["userToken"], &received["appToken"]),
        (&json!(user), &json!(app))
    );
}

#[tokio::test]
async fn what_can_not_be_the_tokens_is_said_without_them_and_never_sent() {
    let hub = SlackHub::new([]).await;
    let mut panel = hub.form().await;
    let long = |start: &str| format!("{start}{}", "k".repeat(1025));
    for (user, app, problem) in [
        (
            "",
            "",
            "The user token is missing. The app-level token is missing.",
        ),
        (USER_TOKEN, "", "The app-level token is missing."),
        (
            APP_TOKEN,
            USER_TOKEN,
            "The two tokens are in each other's place.",
        ),
        (
            "xoxb-DYTEST-bot-1",
            APP_TOKEN,
            "The user token is a bot token, which can't be used.",
        ),
        (
            "DYTEST-user-1",
            APP_TOKEN,
            "The user token doesn't start with xoxp-.",
        ),
        (
            USER_TOKEN,
            USER_TOKEN,
            "The app-level token doesn't start with xapp-.",
        ),
        ("xoxp-", APP_TOKEN, "The user token isn't complete."),
        (
            " xoxp-DYTEST",
            APP_TOKEN,
            "There is a space or a line break in the user token.",
        ),
        (
            USER_TOKEN,
            "xapp-DYTEST\n",
            "There is a space or a line break in the app-level token.",
        ),
        (
            "xoxp-DYTEST-\u{435}",
            APP_TOKEN,
            "There is a character in the user token that can't be part of it.",
        ),
        (&long("xoxp-"), APP_TOKEN, "The user token is too long."),
        (
            USER_TOKEN,
            &long("xapp-"),
            "The app-level token is too long.",
        ),
    ] {
        assert!(matches!(panel.press(tokens(user, app)).await, Next::Again));
        let form = panel.form();
        let said = form.problem.clone().unwrap();
        assert_eq!(
            said,
            format!("{problem} Nothing was sent. Enter both tokens again.")
        );
        assert!(is_entering(&form));
        assert_hidden(&words(&form));
    }
    assert_eq!(hub.received(), 0);
}

#[tokio::test]
async fn refused_tokens_are_no_error_and_both_can_be_entered_again() {
    let replies = [
        ("revoked", "ok", "The user token was revoked in Slack."),
        ("expired", "ok", "The user token has expired."),
        (
            "no-workspace",
            "ok",
            "The user token doesn't belong to one workspace.",
        ),
        (
            "wrong-permissions",
            "ok",
            "exactly the permissions that DraftYak's Slack setup lists.",
        ),
        ("ok", "refused", "Slack refused the app-level token."),
        (
            "ok",
            "missing-permission",
            "doesn't have the permission connections:write.",
        ),
        (
            "unconfirmed",
            "unconfirmed",
            "Slack didn't confirm the user token. Slack didn't confirm the app-level token.",
        ),
        (
            "DYTEST",
            "DYTEST",
            "Nothing was connected. You can enter both tokens again.",
        ),
    ];
    let hub = SlackHub::new(replies.iter().map(|(user, app, _)| awaiting(user, app))).await;
    let mut panel = hub.form().await;
    for (at, (user, app, said)) in replies.iter().enumerate() {
        let form = send(&mut panel).await;
        assert!(is_entering(&form), "{user} {app}");
        let problem = form.problem.clone().unwrap();
        assert!(problem.contains(said), "{user} {app}: {problem}");
        assert!(problem.ends_with("You can enter both tokens again."));
        assert_hidden(&words(&form));
        assert_eq!(hub.received(), at + 1);
    }
}

#[tokio::test]
async fn while_the_hub_may_still_be_checking_there_are_no_fields() {
    for (reply, said) in [
        (
            fails("STALE", false),
            "It is still checking earlier ones, or this connection went on or ended without them. \
             DraftYak's Slack setup shows which. If it ended, start again there.",
        ),
        (
            fails("HUB_TIMED_OUT", true),
            "It isn't known whether the hub got these tokens.",
        ),
        (
            fails("HUB_UNANSWERED", true),
            "It isn't known whether the hub got these tokens.",
        ),
        (
            fails("HUB_ANSWER_INVALID", true),
            "It isn't known whether the hub got these tokens.",
        ),
        (
            fails("UNAVAILABLE", true),
            "It isn't known whether the hub got these tokens.",
        ),
        (
            Reply::Flow(json!({"phase": "checking"})),
            "The hub is still checking these tokens.",
        ),
    ] {
        let hub = SlackHub::new([reply, Reply::Flow(review())]).await;
        let mut panel = hub.form().await;
        let form = send(&mut panel).await;
        assert!(form.problem.clone().unwrap().contains(said), "{form:?}");
        assert!(words(&form).contains("You can enter both tokens again at 13:00:30."));
        assert_eq!((fields(&form).len(), actions(&form)), (0, vec![CLOSE]));
        assert!(form.waiting);

        hub.hub.pass(Duration::from_secs(29));
        send(&mut panel).await;
        assert!(panel.refresh().is_none());
        assert_eq!(
            hub.received(),
            1,
            "nothing is sent again by itself or by a press"
        );

        hub.hub.pass(Duration::from_secs(1));
        assert!(matches!(panel.refresh(), Some(Next::Again)));
        let form = panel.form();
        assert!(is_entering(&form));
        assert!(
            form.problem.unwrap().contains(said),
            "why both are needed again"
        );
        assert!(send(&mut panel).await.problem.is_none());
        assert_eq!(hub.received(), 2, "only what was entered again");
    }
}

#[tokio::test]
async fn what_never_left_this_computer_is_told_apart_from_what_the_hub_refused() {
    let hub = SlackHub::new([
        fails("HUB_UNREACHABLE", false),
        fails("HUB_NOT_READY", false),
        fails("INVALID_REQUEST", false),
        Reply::Flow(review()),
    ])
    .await;
    let mut panel = hub.form().await;
    for said in [
        "The tokens weren't sent. Enter both again.",
        "The tokens weren't sent. Enter both again.",
        "The hub didn't take these tokens.",
    ] {
        let form = send(&mut panel).await;
        assert!(is_entering(&form));
        assert!(form.problem.unwrap().contains(said));
    }
    assert!(send(&mut panel).await.problem.is_none());
}

#[tokio::test]
async fn an_ended_connection_and_a_device_without_the_right_end_the_form() {
    for (reply, said) in [
        (
            // A hub that can't connect Slack yet says the same.
            fails("NOT_FOUND", false),
            "The hub didn't take these tokens. It may not be able to do that yet, or it doesn't \
             know this connection any more.",
        ),
        (
            fails("FORBIDDEN", false),
            "This device may not do this on this hub.",
        ),
        (
            fails("HUB_IDENTITY_MISMATCH", false),
            "Something else answered at the hub's address.",
        ),
        (
            fails("DYTEST_OTHER", false),
            "This couldn't be done (DYTEST_OTHER).",
        ),
        (failed("expired"), "This connection took too long."),
        (
            failed("cancelled"),
            "This connection was cancelled. The hub kept no token.",
        ),
        (failed("too-many-tries"), "Too many tokens were tried"),
        (
            failed("wrong-workspace"),
            "another workspace or user than the account",
        ),
        (
            failed("already-connected"),
            "are connected already. The hub kept no token.",
        ),
        (
            failed("store-failed"),
            "The hub ended this connection. The hub kept no token.",
        ),
    ] {
        let hub = SlackHub::new([reply]).await;
        let mut panel = hub.form().await;
        let form = send(&mut panel).await;
        assert!(words(&form).contains(said), "{said}: {}", words(&form));
        assert_eq!((actions(&form), form.waiting), (vec![CLOSE], false));
        send(&mut panel).await;
        assert_eq!(hub.received(), 1);
    }

    let hub = SlackHub::new([]).await;
    let open = || SlackTokens::open(Arc::new(hub.clone()), timer(&hub.hub), FLOW.to_owned());
    hub.hub.state().capabilities.retain(|held| *held != "admin");
    assert_eq!(open().await.err(), Some("DEVICE_CAPABILITY_MISSING"));
    hub.hub.state().confirmed = false;
    assert_eq!(open().await.err(), Some("DEVICE_NOT_CONFIRMED"));
}

#[tokio::test]
async fn the_tokens_cross_the_pinned_connection_once_answered_twice_or_never() {
    let status = json!({
        "deviceId": DEVICE, "epoch": 3, "confirmed": true, "testUpstreams": false,
        "capabilities": ["admin"],
    });
    let status = json!({"text": status.to_string()});
    for (answer, said) in [
        (twice(&review()), "Slack confirmed both tokens"),
        (json!({"drop": true}), "It isn't known whether the hub got"),
    ] {
        let (records, key) = (TestStore::new(), HubKey::new());
        let (peer, _) = paired(&records, PROFILE, &key, json!([status, answer])).await;
        let client = Arc::new(HubClient::new(opened(&records, PROFILE).await));
        let form = SlackTokens::open(client, Timer::system(), FLOW.to_owned()).await;
        let mut panel = form.unwrap();
        for _ in 0..2 {
            let form = send(&mut panel).await;
            assert!(words(&form).contains(said), "{}", words(&form));
        }

        assert_eq!(peer.event("request")["path"], "/device/v1/status");
        let sent = peer.event("request");
        assert_eq!(sent["path"], "/device/v1/accounts/slack/flow/tokens");
        let body = jcs::parse_strict(sent["body"].as_str().unwrap().as_bytes());
        let tokens = json!({"flowId": FLOW, "userToken": USER_TOKEN, "appToken": APP_TOKEN});
        assert_eq!(body.unwrap(), tokens);
        let ended = peer.stop();
        assert_eq!((ended.requests, ended.unexpected), (2, 0));
    }
}

#[tokio::test]
async fn an_answer_that_is_not_known_here_shows_nothing_of_it() {
    for flow in [
        json!({}),
        json!({"phase": "DYTEST", "check": "DYTEST"}),
        json!({"phase": 1}),
    ] {
        let hub = SlackHub::new([Reply::Flow(flow)]).await;
        let mut panel = hub.form().await;
        let form = send(&mut panel).await;
        assert!(words(&form).contains("The hub has both tokens."));
        assert_hidden(&words(&form));
    }
}

#[tokio::test]
async fn a_late_answer_leaves_one_press_and_shows_no_token_while_it_is_awaited() {
    let (answer, late) = oneshot::channel();
    let hub = SlackHub::new([Reply::Late(late)]).await;
    let desk = Desk::default();
    let serial = desk.open(Box::new(hub.form().await));
    let press = || desk.press(serial, tokens(USER_TOKEN, APP_TOKEN), &Clock::system());
    let running = tokio::spawn(press().unwrap().run());
    while hub.received() == 0 && !running.is_finished() {
        tokio::task::yield_now().await;
    }
    assert_eq!(press().err(), Some("PANEL_BUSY"));
    let other = Box::new(hub.form().await);
    assert_eq!(desk.open_if_free(other), Err("APPROVAL_WINDOW_BUSY"));
    assert_hidden(&dump(&desk));

    answer.send(review()).unwrap();
    assert_eq!(running.await.unwrap(), Ok(After::Stay));
    assert_eq!(press().err(), Some("PANEL_CHANGED"));
    assert_eq!(hub.received(), 1);
    assert!(dump(&desk).contains("Slack confirmed both tokens."));
    assert_hidden(&dump(&desk));
}

#[tokio::test]
async fn closing_in_the_middle_forgets_the_tokens_and_the_answer() {
    let (answer, late) = oneshot::channel();
    let hub = SlackHub::new([Reply::Late(late), Reply::Flow(review())]).await;
    let desk = Desk::default();
    let serial = desk.open(Box::new(hub.form().await));
    let pressed = desk.press(serial, tokens(USER_TOKEN, APP_TOKEN), &Clock::system());
    let running = tokio::spawn(pressed.unwrap().run());
    while hub.received() == 0 && !running.is_finished() {
        tokio::task::yield_now().await;
    }
    desk.close(serial).unwrap();
    assert_eq!(running.await.unwrap(), Err("PANEL_CLOSED"));
    assert!(answer.send(review()).is_err(), "nobody waits for it");
    assert!(desk.shown().is_none());
    assert_hidden(&dump(&desk));
    assert_eq!(hub.received(), 1);

    // The next form starts empty, and nothing was kept for it.
    let mut next = hub.form().await;
    assert!(is_entering(&next.form()) && next.form().problem.is_none());
    next.closed();
    send(&mut next).await;
    assert_eq!(hub.received(), 1, "a closed form sends nothing");
}
