//! What the tray says. Counts and times come only from the last read that worked: after a failed one
//! they are gone rather than old.

use draftyak_protocol::hub_runtime::SchedulerState;
use draftyak_protocol::scheduled_summary::ScheduledSummary;

use super::hub::HubState;
use super::send::{address, others, when};
use crate::autostart::Shown;

const LONGEST_RECIPIENT: usize = 40;
/// Windows cuts a tooltip at 128 UTF-16 units, its closing zero included.
const LONGEST_TOOLTIP: usize = 127;

/// What the system did with the hub's last request to stay awake.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Awake {
    #[default]
    NotAsked,
    Held,
    NotHeld,
}

pub struct Facts {
    pub hub: HubState,
    pub summary: Option<ScheduledSummary>,
    pub awake: Awake,
    /// The last Pause or Resume sync didn't work.
    pub pause_failed: bool,
    pub autostart: Shown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Pause {
    /// The hub's state isn't known, so there is nothing to change.
    Unknown,
    Running,
    Paused,
}

impl Pause {
    pub fn text(self) -> &'static str {
        match self {
            Self::Unknown | Self::Running => "Pause sync",
            Self::Paused => "Resume sync",
        }
    }

    pub fn enabled(self) -> bool {
        self != Self::Unknown
    }
}

/// Plain text; a menu still has to escape `&`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct View {
    pub status: &'static str,
    pub approvals: String,
    pub next: String,
    pub pause: Pause,
    /// Whether another device can be paired: only the hub's own computer does that.
    pub pair: bool,
    pub autostart: Shown,
    /// Without recipients: it shows to anyone who can see the screen.
    pub tooltip: String,
}

pub fn view(facts: &Facts) -> View {
    let summary = facts
        .summary
        .as_ref()
        .filter(|_| facts.hub == HubState::Running);
    let status = status(facts, summary);
    let approvals = match summary.map(ScheduledSummary::pending_approval_count) {
        None => "Approvals: not known".to_owned(),
        Some(0) => "Nothing waits for your approval".to_owned(),
        Some(1) => "1 draft waits for your approval".to_owned(),
        Some(count) => format!("{count} drafts wait for your approval"),
    };
    let (next, briefly) = next(summary);
    View {
        status,
        tooltip: cut(&format!("{status}\n{approvals}\n{briefly}")),
        approvals,
        next,
        pause: match summary.map(|summary| summary.scheduling().sync_paused) {
            None => Pause::Unknown,
            Some(false) => Pause::Running,
            Some(true) => Pause::Paused,
        },
        pair: facts.hub == HubState::Running,
        autostart: facts.autostart,
    }
}

fn status(facts: &Facts, summary: Option<&ScheduledSummary>) -> &'static str {
    match (facts.hub, summary) {
        (HubState::Elsewhere, _) => "DraftYak runs no hub on this computer",
        (HubState::Starting, _) => "DraftYak is starting",
        (HubState::Opening, _) => "DraftYak is opening its mail store: a large one takes minutes",
        (HubState::Stopped, _) => "DraftYak has stopped: nothing is sent or synced",
        (HubState::Running, _) if facts.pause_failed => "Sync couldn't be changed: try again",
        (HubState::Running, None) => "DraftYak is running, but its schedule can't be read",
        (HubState::Running, Some(summary)) => {
            let scheduling = summary.scheduling();
            if scheduling.scheduler == SchedulerState::Unavailable {
                "DraftYak is running, but can't send on schedule"
            } else if facts.awake == Awake::NotHeld {
                "This computer may sleep before a scheduled send"
            } else if scheduling.sync_paused {
                "Sync is paused. Scheduled sends still go out."
            } else {
                "DraftYak is running"
            }
        }
    }
}

/// The next send for the menu, and without its recipient for the tooltip.
fn next(summary: Option<&ScheduledSummary>) -> (String, String) {
    let same = |text: &str| (text.to_owned(), text.to_owned());
    let Some(summary) = summary else {
        return same("Next send: not known");
    };
    let Some(item) = summary.items().first() else {
        return same("No scheduled sends");
    };
    let when = when(item);
    let time = format!("Next send: {} {}", when.local, when.zone);
    let to = address(item, LONGEST_RECIPIENT) + &others(item);
    let more = match summary.scheduled_count() {
        1 => String::new(),
        count => format!(" (1 of {count})"),
    };
    (format!("{time}{more}, {}: {to}", item.alias()), time)
}

fn cut(text: &str) -> String {
    let mut units = 0;
    text.chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= LONGEST_TOOLTIP
        })
        .collect()
}
