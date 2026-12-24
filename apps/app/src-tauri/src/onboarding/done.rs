//! The end of the setup. It is only said after the hub itself has confirmed this computer.

use crate::approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Tone, Work};

pub(super) struct Done {
    notes: Vec<&'static str>,
}

impl Done {
    pub fn new(notes: Vec<&'static str>) -> Self {
        Self { notes }
    }
}

impl Panel for Done {
    fn form(&self) -> Form {
        let mut blocks = vec![Block::Text {
            text: "Your PIN is set, and this computer can approve messages. Each send asks for the PIN again.".into(),
        }];
        blocks.extend(self.notes.iter().map(|note| Block::Notice {
            tone: Tone::Info,
            text: (*note).into(),
        }));
        Form {
            title: "DraftYak is ready",
            blocks,
            problem: None,
            buttons: vec![Button {
                action: "close",
                label: "Close",
                style: Style::Main,
                enabled: true,
            }],
            waiting: false,
        }
    }

    fn press(&mut self, _: Press) -> Work<'_> {
        Box::pin(async { Next::Close })
    }
}
