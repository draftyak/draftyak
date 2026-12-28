//! The way out for a hub that refused the recovery code of its start. It does that only when it took
//! another code earlier and has no owner. So there is no mail in it, as long as this app can't bring
//! a hub back from a backup: that one has mail before it has an owner.

use std::sync::Arc;

use super::recovery::RecoveryKeeper;
use crate::{
    approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Work},
    transport_adapter::HubClient,
};

const AGAIN: &str = "again";
const NEW: &str = "new";
const LATER: &str = "later";

pub(super) struct NewHubPanel {
    /// `None` while this device's own keys can't be read.
    client: Option<Arc<HubClient>>,
    recovery: Arc<RecoveryKeeper>,
    restart: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    problem: Option<String>,
}

impl NewHubPanel {
    pub fn new(
        client: Option<Arc<HubClient>>,
        recovery: Arc<RecoveryKeeper>,
        restart: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    ) -> Self {
        Self {
            client,
            recovery,
            restart,
            problem: None,
        }
    }

    /// The new hub has another identity, so this computer first forgets the old one. The next start
    /// then pairs again.
    async fn begin_anew(&self) -> Result<(), &'static str> {
        let client = self.client.as_ref().ok_or("STORE_UNAVAILABLE")?;
        let forgotten = client.trust().forget().await;
        forgotten.map_err(|error| error.code())?;
        self.recovery.begin_anew();
        (self.restart)()
    }
}

impl Panel for NewHubPanel {
    fn form(&self) -> Form {
        let text = |text: &str| Block::Text { text: text.into() };
        let button = |action, label, style| Button {
            action,
            label,
            style,
            enabled: true,
        };
        Form {
            title: "Your hub needs a fresh start",
            blocks: vec![
                text(
                    "Your hub didn't start, because it was set up with a recovery code that this computer doesn't have. Nobody ever saw that code, so no backup of this hub could be opened.",
                ),
                text(
                    "The hub has no PIN and no mail yet. DraftYak can move its files into a folder beside it and start with a new hub and a new code. Nothing is deleted.",
                ),
            ],
            problem: self.problem.clone(),
            buttons: vec![
                button(NEW, "Start with a new hub", Style::Main),
                button(AGAIN, "Try again", Style::Plain),
                button(LATER, "Not now", Style::Plain),
            ],
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            let done = match press.action.as_str() {
                AGAIN => (self.restart)(),
                NEW => self.begin_anew().await,
                LATER => return Next::Close,
                _ => return Next::Again,
            };
            match done {
                Ok(()) => Next::Close,
                Err(code) => {
                    self.problem = Some(format!(
                        "That didn't work ({code}). Quit DraftYak, open it again and try once more."
                    ));
                    Next::Again
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
