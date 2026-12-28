//! What helps when the file that says where the hub is can't be read. Nothing starts until then,
//! and the page looks as if DraftYak were new.

use std::sync::Arc;

use super::{
    blocking,
    choice::{Choice, ChoiceRefusal},
};
use crate::approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Work};

const AGAIN: &str = "again";
const LATER: &str = "later";

pub(super) struct LostChoicePanel {
    choice: Arc<Choice>,
    /// A newer DraftYak wrote the file. It stays for that one.
    newer: bool,
    problem: Option<String>,
}

impl LostChoicePanel {
    pub fn new(choice: Arc<Choice>, newer: bool) -> Self {
        Self {
            choice,
            newer,
            problem: None,
        }
    }
}

impl Panel for LostChoicePanel {
    fn form(&self) -> Form {
        let text = |text: &str| Block::Text { text: text.into() };
        let button = |action, label, style| Button {
            action,
            label,
            style,
            enabled: true,
        };
        let (title, blocks, buttons) = if self.newer {
            (
                "This DraftYak is too old",
                vec![text(
                    "A newer DraftYak wrote down on this computer where your hub is, and this one can't read that. Install the newest DraftYak. Then all goes on as before.",
                )],
                vec![button(LATER, "Close", Style::Main)],
            )
        } else {
            (
                "DraftYak doesn't know any more where your hub is",
                vec![
                    text(
                        "The small file that says whether your hub is on this computer is damaged. Your hub, your mail and the keys are as they were.",
                    ),
                    text(
                        "DraftYak can ask you again in its main window. Choose there what you chose before, and all goes on.",
                    ),
                ],
                vec![
                    button(AGAIN, "Ask me again", Style::Main),
                    button(LATER, "Not now", Style::Plain),
                ],
            )
        };
        Form {
            title,
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match press.action.as_str() {
                LATER => return Next::Close,
                AGAIN if !self.newer => {}
                _ => return Next::Again,
            }
            let choice = self.choice.clone();
            match blocking(move || choice.drop_damaged().map_err(ChoiceRefusal::code)).await {
                Ok(()) => Next::Close,
                Err(code) => {
                    self.problem = Some(format!(
                        "The file couldn't be removed ({code}). Quit DraftYak, open it again and try once more."
                    ));
                    Next::Again
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
