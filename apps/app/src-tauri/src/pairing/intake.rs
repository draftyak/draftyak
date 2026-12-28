//! Where pairing codes come in. A link fills in the first step of the approval window's panel and
//! does nothing else: whoever made it can open that step, and only the owner goes on from there.

use super::{Connector, Problem, connect::Connect};
use crate::{
    approval::{desk::PANEL_BUSY, panel::Panel},
    instance::PendingLink,
};

/// How the panel gets the approval window.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Place {
    /// Instead of what the window shows: the owner asked for it, or that is a pairing too.
    Take,
    /// Only while the window shows nothing. Any web page can hand a link to the system, so a link
    /// never takes the window away from another matter.
    IfFree,
}

/// Puts a panel into the approval window, or closes it and says why with a fixed code.
pub type Show = Box<dyn Fn(Box<dyn Panel>, Place) -> Result<(), &'static str> + Send + Sync>;

pub struct Intake {
    connector: Connector,
    show: Show,
}

impl Intake {
    pub fn new(connector: Connector, show: Show) -> Self {
        Self { connector, show }
    }

    pub fn connector(&self) -> &Connector {
        &self.connector
    }

    /// Opens the panel for the owner: where a pairing stands, or its first step.
    pub fn open(&self, pending: &PendingLink) -> Result<(), &'static str> {
        self.connector.openable().map_err(Problem::code)?;
        if let Some(link) = pending.take() {
            // The panel says what came of it.
            let _ = self.connector.offer(link.code());
        }
        self.present(Place::Take)
    }

    /// Opens the consent step for the newest link. An error is a fixed code for the log. The owner
    /// reads the reason in the window.
    pub fn link(&self, pending: &PendingLink) -> Result<(), &'static str> {
        let Some(link) = pending.take() else {
            return Ok(());
        };
        let offered = self.connector.offer(link.code()).map_err(Problem::code);
        let on_show = self.connector.is_shown();
        if on_show && offered == Err(Problem::Busy.code()) {
            return offered;
        }
        let place = if on_show { Place::Take } else { Place::IfFree };
        match self.present(place) {
            Ok(()) => offered,
            // The owner's last press there still runs. What it leaves on show is this link.
            Err(PANEL_BUSY) if on_show => offered,
            Err(code) => {
                pending.put_back(link);
                Err(code)
            }
        }
    }

    fn present(&self, place: Place) -> Result<(), &'static str> {
        let panel: Connect = self.connector.panel();
        (self.show)(Box::new(panel), place)
    }
}
