//! The form for the two tokens of the owner's own Slack app. They go to the paired hub once for each
//! time that they are entered, and to nothing else. The main window learns only that it opened.

use std::{sync::Arc, time::Duration};

use draftyak_protocol::{
    jcs,
    slack_connect::{check_app_token, check_user_token},
    statements::pair_confirm::DeviceCapability,
};
use serde_json::Value;

use super::panel::{CLOSE, Timer, button, notice};
use crate::approval::{
    admin_confirm::{Approver, Failure, explain, passing},
    operation::Refusal,
    panel::{Block, Form, Next, Panel, Press, Style, Tone, Work},
    secret::{self, Secret},
};

const SEND: &str = "send";
const USER: &str = "user-token";
const APP: &str = "app-token";
/// `xoxp-` or `xapp-` and 1,024 more characters.
const LONGEST: usize = 1029;
/// The hub asks Slack about the tokens for up to 25 seconds and takes no others until then.
const CHECK: Duration = Duration::from_secs(30);

enum Stage {
    Enter,
    /// The hub may still be checking tokens. The fields come back after this.
    Wait(Duration),
    /// The hub has both tokens.
    Done(&'static str),
    Over(String),
    Closed,
}

pub struct SlackTokens {
    hub: Arc<dyn Approver>,
    timer: Timer,
    flow: String,
    stage: Stage,
    problem: Option<String>,
}

impl SlackTokens {
    /// The form for the hub's Slack connection `flow`, if this device may connect an account.
    pub async fn open(
        hub: Arc<dyn Approver>,
        timer: Timer,
        flow: String,
    ) -> Result<Self, &'static str> {
        let status = hub.device_status().await.map_err(|failure| failure.code)?;
        if !status.confirmed {
            return Err(Refusal::Unconfirmed.code());
        }
        if !status.capabilities.contains(&DeviceCapability::Admin) {
            return Err(Refusal::Capability.code());
        }
        Ok(Self {
            hub,
            timer,
            flow,
            stage: Stage::Enter,
            problem: None,
        })
    }

    /// Whether the fields are due again.
    fn is_due(&self) -> bool {
        matches!(self.stage, Stage::Wait(until) if self.timer.now() >= until)
    }

    fn wait(&mut self, problem: &str) {
        self.stage = Stage::Wait(self.timer.now() + CHECK);
        self.problem = Some(problem.to_owned());
    }

    async fn send(&mut self, mut press: Press) {
        let (user, app) = (
            Secret::take(&mut press, USER),
            Secret::take(&mut press, APP),
        );
        if let Some(fault) = fault(&user, &app) {
            self.problem = Some(format!(
                "{fault} Nothing was sent. Enter both tokens again."
            ));
            return;
        }
        let body = secret::object(&[
            ("flowId", &self.flow),
            ("userToken", user.reveal()),
            ("appToken", app.reveal()),
        ]);
        drop((user, app));
        match self.hub.ask("tokens", None, Some(&body)).await {
            Ok(view) => self.answered(&jcs::parse_strict(&view).unwrap_or_default()),
            Err(failure) => self.failed(failure),
        }
    }

    /// The members of the flow are the hub's own. Only words from here are shown for them, and
    /// general ones for what isn't known here.
    fn answered(&mut self, flow: &Value) {
        match flow["phase"].as_str() {
            Some("awaiting-tokens") => self.problem = Some(refused(&flow["check"])),
            Some("checking") => self.wait("The hub is still checking these tokens."),
            Some("failed") => self.stage = Stage::Over(ended(&flow["reason"])),
            Some("review") => {
                self.stage = Stage::Done(
                    "Slack confirmed both tokens. Nothing is connected yet: go back to DraftYak \
                     and confirm the account.",
                );
            }
            _ => {
                self.stage = Stage::Done(
                    "The hub has both tokens. DraftYak's Slack setup shows what came of them.",
                );
            }
        }
    }

    /// No failure sends the tokens again. They are gone from here, whatever the hub did.
    fn failed(&mut self, failure: Failure) {
        match failure.code {
            "STALE" => self.wait(
                "The hub didn't take these tokens. It is still checking earlier ones, or this \
                 connection went on or ended without them. DraftYak's Slack setup shows which. If \
                 it ended, start again there.",
            ),
            _ if failure.may_have_applied => self.wait(
                "It isn't known whether the hub got these tokens. DraftYak's Slack setup shows \
                 where the connection stands. If it still asks for tokens, enter both again.",
            ),
            "INVALID_REQUEST" | "TOO_LARGE" => {
                self.problem = Some(
                    "The hub didn't take these tokens. Copy both from Slack and enter them again."
                        .into(),
                );
            }
            code if passing(code) => {
                self.problem = Some(format!(
                    "{} The tokens weren't sent. Enter both again.",
                    explain(code)
                ));
            }
            // Also the answer of a hub that can't connect Slack yet.
            "NOT_FOUND" => {
                self.stage = Stage::Over(
                    "The hub didn't take these tokens. It may not be able to do that yet, or it \
                     doesn't know this connection any more. Look at DraftYak's Slack setup."
                        .into(),
                );
            }
            code => self.stage = Stage::Over(explain(code)),
        }
    }
}

/// What is wrong with the entered tokens, before the hub is asked and without a part of them.
fn fault(user: &Secret, app: &Secret) -> Option<String> {
    if check_app_token(user.reveal()) && check_user_token(app.reveal()) {
        return Some("The two tokens are in each other's place.".into());
    }
    let single = |token: &Secret, what: &str, start: &str, fits: fn(&str) -> bool| {
        token.fault(what, LONGEST).or_else(|| {
            let value = token.reveal();
            if fits(value) {
                None
            } else if value.starts_with("xoxb-") {
                Some(format!("The {what} is a bot token, which can't be used."))
            } else if value.starts_with(start) {
                Some(format!("The {what} isn't complete."))
            } else {
                Some(format!("The {what} doesn't start with {start}."))
            }
        })
    };
    let faults: Vec<String> = [
        single(user, "user token", "xoxp-", check_user_token),
        single(app, "app-level token", "xapp-", check_app_token),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!faults.is_empty()).then(|| faults.join(" "))
}

/// What Slack said about tokens that the hub didn't keep.
fn refused(check: &Value) -> String {
    let user = match check["userToken"].as_str() {
        Some("revoked") => "The user token was revoked in Slack.",
        Some("expired") => "The user token has expired.",
        Some("no-workspace") => "The user token doesn't belong to one workspace.",
        Some("wrong-permissions") => {
            "The user token doesn't have exactly the permissions that DraftYak's Slack setup lists."
        }
        Some("unconfirmed") => "Slack didn't confirm the user token.",
        _ => "",
    };
    let app = match check["appToken"].as_str() {
        Some("refused") => "Slack refused the app-level token.",
        Some("missing-permission") => {
            "The app-level token doesn't have the permission connections:write."
        }
        Some("unconfirmed") => "Slack didn't confirm the app-level token.",
        _ => "",
    };
    let said = [
        user,
        app,
        "Nothing was connected. You can enter both tokens again.",
    ];
    let said: Vec<&str> = said.into_iter().filter(|part| !part.is_empty()).collect();
    said.join(" ")
}

/// Why the hub ended the connection.
fn ended(reason: &Value) -> String {
    let why = match reason.as_str() {
        Some("cancelled") => return "This connection was cancelled. The hub kept no token.".into(),
        Some("already-connected") => {
            return "This workspace and user are connected already. The hub kept no token.".into();
        }
        Some("expired") => "This connection took too long.",
        Some("too-many-tries") => "Too many tokens were tried for this connection.",
        Some("wrong-workspace") => {
            "These tokens belong to another workspace or user than the account."
        }
        _ => "The hub ended this connection.",
    };
    format!("{why} The hub kept no token. Start again in DraftYak's Slack setup.")
}

fn fields() -> Vec<Block> {
    let token = |name, label, hint| Block::Secret {
        name,
        label,
        hint: Some(hint),
        digits: false,
        max: LONGEST,
    };
    vec![
        Block::Text {
            text: "Slack shows both tokens at api.slack.com/apps, on the pages of the app that \
                   you made for DraftYak."
                .into(),
        },
        token(
            USER,
            "User OAuth Token",
            "On the page OAuth & Permissions. It starts with xoxp-. The bot token, which starts \
             with xoxb-, is another one.",
        ),
        token(
            APP,
            "App-Level Token",
            "On the page Basic Information, under App-Level Tokens. It starts with xapp-. Make it \
             with the permission connections:write.",
        ),
        notice(
            Tone::Info,
            "This window sends them to your hub and nowhere else. The hub checks them with Slack, \
             which can take half a minute, and stores them encrypted once you confirm the account.",
        ),
    ]
}

impl Panel for SlackTokens {
    fn form(&self) -> Form {
        let close = |style| button(CLOSE, "Close", style);
        let mut waiting = false;
        let (blocks, buttons) = match &self.stage {
            Stage::Wait(until) if !self.is_due() => {
                waiting = true;
                let text = format!(
                    "You can enter both tokens again at {}.",
                    self.timer.shows(*until)
                );
                (vec![notice(Tone::Info, text)], vec![close(Style::Plain)])
            }
            Stage::Enter | Stage::Wait(_) => (
                fields(),
                vec![
                    button(SEND, "Check these tokens", Style::Main),
                    button(CLOSE, "Cancel", Style::Plain),
                ],
            ),
            Stage::Done(text) => (vec![notice(Tone::Info, *text)], vec![close(Style::Main)]),
            Stage::Over(text) => (
                vec![notice(Tone::Warning, text.as_str())],
                vec![close(Style::Main)],
            ),
            Stage::Closed => (Vec::new(), vec![close(Style::Main)]),
        };
        Form {
            title: "Enter Slack's two tokens",
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            if press.action == CLOSE {
                self.closed();
                return Next::Close;
            }
            self.refresh();
            if press.action == SEND && matches!(self.stage, Stage::Enter) {
                self.problem = None;
                self.send(press).await;
            }
            Next::Again
        })
    }

    fn refresh(&mut self) -> Option<Next> {
        self.is_due().then(|| {
            self.stage = Stage::Enter;
            Next::Again
        })
    }

    fn closed(&mut self) {
        self.stage = Stage::Closed;
        self.problem = None;
    }
}

#[cfg(test)]
pub(crate) mod tests;
