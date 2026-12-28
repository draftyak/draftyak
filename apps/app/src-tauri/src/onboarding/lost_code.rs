//! What is left to say when the kept recovery code is damaged and its hub has an owner: nobody can
//! show the code any more. The entry goes once its owner has read that.

use std::sync::Arc;

use super::recovery::{RecoveryKeeper, forget};
use crate::approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Work};

const CLOSE: &str = "close";

pub(super) struct LostCodePanel {
    keeper: Arc<RecoveryKeeper>,
}

impl LostCodePanel {
    pub fn new(keeper: Arc<RecoveryKeeper>) -> Self {
        Self { keeper }
    }
}

impl Panel for LostCodePanel {
    fn form(&self) -> Form {
        let text = |text: &str| Block::Text { text: text.into() };
        Form {
            title: "Your recovery code is gone",
            blocks: vec![
                text(
                    "This computer kept the recovery code of your hub until you had written it down. That copy is damaged now, so nobody can show the code any more. If you have no note of it, nobody can open a backup of this hub.",
                ),
                text("Your hub, your mail and your PIN are as they were."),
            ],
            problem: None,
            buttons: vec![Button {
                action: CLOSE,
                label: "Close",
                style: Style::Main,
                enabled: true,
            }],
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            if press.action != CLOSE {
                return Next::Again;
            }
            // An entry that stays brings these words back at the next start.
            let _ = forget(&self.keeper).await;
            Next::Close
        })
    }
}

#[cfg(test)]
mod tests;
