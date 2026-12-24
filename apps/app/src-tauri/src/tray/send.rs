//! A scheduled send in words, for the tray and the Quit list.

use draftyak_protocol::schedule::render_local_wall_time;
use draftyak_protocol::scheduled_summary::ScheduledItem;
use draftyak_protocol::snapshot::Schedule;

const UTC: &str = "Etc/UTC";

/// When a send goes out: its instant on the clock of the zone it was approved in.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct When {
    /// `2026-12-24 09:00`.
    pub local: String,
    pub zone: String,
    /// The time shown at approval, where today's zone rules put the same instant elsewhere.
    pub approved_as: Option<String>,
}

pub fn when(item: &ScheduledItem) -> When {
    let (zone, approved) = match item.schedule() {
        Schedule::At {
            zone,
            local_wall_time,
            ..
        } => (zone.as_str(), local_wall_time.as_str()),
        Schedule::Now {} => (UTC, ""),
    };
    match render_local_wall_time(item.not_before(), zone) {
        Ok(rendered) => When {
            local: minutes(&rendered),
            zone: zone.to_owned(),
            approved_as: (rendered != approved).then(|| minutes(approved)),
        },
        // A zone this build doesn't know: the instant itself is still exact.
        Err(_) => When {
            local: render_local_wall_time(item.not_before(), UTC)
                .map_or_else(|_| "an unknown time".to_owned(), |utc| minutes(&utc)),
            zone: "UTC".to_owned(),
            approved_as: Some(format!("{} {zone}", minutes(approved))),
        },
    }
}

/// `2026-12-24T09:00-06:00` without its offset.
fn minutes(wall_time: &str) -> String {
    wall_time
        .get(..16)
        .unwrap_or(wall_time)
        .replacen('T', " ", 1)
}

/// The first recipient, cut to `longest` characters and marked where it or the hub's text is cut.
pub fn address(item: &ScheduledItem, longest: usize) -> String {
    let mut shown: String = item.destination().chars().take(longest).collect();
    if item.destination_truncated() || shown.len() < item.destination().len() {
        shown.push('…');
    }
    if shown.is_empty() {
        shown.push_str("no recipient");
    }
    shown
}

/// How many recipients there are beside the first, for the end of a line.
pub fn others(item: &ScheduledItem) -> String {
    match item.more_recipients() {
        0 => String::new(),
        more => format!(" and {more} more"),
    }
}
