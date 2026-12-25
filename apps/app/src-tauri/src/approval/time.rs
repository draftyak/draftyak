//! Send times, deadlines and availability in the approval window's words: English, 24-hour time,
//! and always the zone, the offset and how far away the instant is.
//!
//! The shared schedule helper turns an instant into local time from the bundled time-zone
//! database, so this window and the hub agree. Only the name of this computer's zone comes from
//! the system.

use draftyak_protocol::{
    hub_runtime::{HubMode, SchedulerState, SchedulingStatus},
    schedule::render_local_wall_time,
    snapshot::Schedule,
};
use jiff::{Timestamp, civil, tz::TimeZone};
use serde::Serialize;

use super::snapshot::Review;

const MINUTE_MS: u64 = 60_000;
const HORIZON_MS: u64 = 30 * 24 * 60 * MINUTE_MS;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Info,
    Warning,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Notice {
    pub tone: Tone,
    pub text: String,
}

impl Notice {
    pub fn info(text: impl Into<String>) -> Self {
        Self {
            tone: Tone::Info,
            text: text.into(),
        }
    }

    pub fn warning(text: impl Into<String>) -> Self {
        Self {
            tone: Tone::Warning,
            text: text.into(),
        }
    }
}

/// A labelled value: this window's own words, or printable ASCII such as an ID.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Row {
    pub label: &'static str,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Row {
    pub fn new(label: &'static str, value: impl Into<String>, note: Option<String>) -> Self {
        Self {
            label,
            value: value.into(),
            note,
        }
    }
}

/// This computer's time and zone at one moment.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Clock {
    now: u64,
    zone: Option<String>,
}

impl Clock {
    /// `zone` counts only when the bundled database has it.
    pub fn new(now: u64, zone: Option<&str>) -> Self {
        Self {
            now,
            zone: zone
                .filter(|zone| render_local_wall_time(now, zone).is_ok())
                .map(str::to_owned),
        }
    }

    pub fn system() -> Self {
        let zone = TimeZone::try_system().ok();
        Self::new(
            u64::try_from(Timestamp::now().as_millisecond()).unwrap_or(0),
            zone.as_ref().and_then(TimeZone::iana_name),
        )
    }

    pub fn now(&self) -> u64 {
        self.now
    }

    pub fn zone(&self) -> Option<&str> {
        self.zone.as_deref()
    }

    /// An instant in this computer's zone, or in UTC when the zone isn't known.
    pub fn here(&self, instant: u64) -> Option<Local> {
        self.zone()
            .and_then(|zone| Local::at(instant, zone))
            .or_else(|| Local::at(instant, "UTC"))
    }
}

/// An instant as a zone's clocks show it, to the minute.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Local {
    /// `Thursday 24 December 2026, 09:00`
    pub date_time: String,
    /// `UTC-05:00, America/New_York`
    pub zone: String,
}

impl Local {
    pub fn at(instant: u64, zone: &str) -> Option<Self> {
        let wall = render_local_wall_time(instant, zone).ok()?;
        let (date_time, offset) = wall.split_at_checked(16)?;
        let date_time: civil::DateTime = date_time.parse().ok()?;
        Some(Self {
            date_time: date_time.strftime("%A %-d %B %Y, %H:%M").to_string(),
            zone: format!("UTC{offset}, {zone}"),
        })
    }
}

/// The exact instant, such as `2026-12-24T14:00:00Z`.
fn utc(instant: u64) -> String {
    i64::try_from(instant / 1000)
        .ok()
        .zip(i32::try_from(instant % 1000).ok())
        .and_then(|(seconds, millis)| Timestamp::new(seconds, millis * 1_000_000).ok())
        .map_or_else(|| format!("{instant} ms"), |instant| instant.to_string())
}

fn count(amount: u64, unit: &str) -> String {
    format!("{amount} {unit}{}", if amount == 1 { "" } else { "s" })
}

/// How far away an instant is, in whole units of elapsed time that never overstate it.
fn relative(instant: u64, now: u64) -> String {
    let minutes = instant.abs_diff(now) / MINUTE_MS;
    let pair = |large: String, amount: u64, unit: &str| match amount {
        0 => large,
        _ => format!("{large} {}", count(amount, unit)),
    };
    let span = match minutes {
        0 => "less than a minute".to_owned(),
        1..60 => count(minutes, "minute"),
        60..2880 => pair(count(minutes / 60, "hour"), minutes % 60, "minute"),
        _ => pair(count(minutes / 1440, "day"), minutes % 1440 / 60, "hour"),
    };
    if instant > now {
        format!("in {span}")
    } else {
        format!("{span} ago")
    }
}

fn lateness(seconds: u64) -> String {
    match seconds {
        0..3600 => count(seconds / 60, "minute"),
        _ => count(seconds / 3600, "hour"),
    }
}

/// Why approving would be pointless now. The hub decides; this only spares the PIN.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Obstacle {
    NotPending,
    RequestEnded,
    SendTimePassed,
    SendTimeTooFar,
    LocalTimeMismatch,
}

impl Obstacle {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotPending => "APPROVAL_NOT_PENDING",
            Self::RequestEnded => "APPROVAL_REQUEST_ENDED",
            Self::SendTimePassed => "APPROVAL_SEND_TIME_PASSED",
            Self::SendTimeTooFar => "APPROVAL_SEND_TIME_TOO_FAR",
            Self::LocalTimeMismatch => "APPROVAL_LOCAL_TIME_MISMATCH",
        }
    }
}

pub fn obstacle(review: &Review, now: u64) -> Option<Obstacle> {
    if review.state() != "PENDING_APPROVAL" {
        return Some(Obstacle::NotPending);
    }
    if now >= review.expires_at() {
        return Some(Obstacle::RequestEnded);
    }
    match review.snapshot().schedule() {
        Schedule::Now {} => None,
        Schedule::At { not_before, .. } if *not_before <= now => Some(Obstacle::SendTimePassed),
        Schedule::At { not_before, .. } if not_before - now > HORIZON_MS => {
            Some(Obstacle::SendTimeTooFar)
        }
        Schedule::At { .. } => {
            (!review.local_time_matches()).then_some(Obstacle::LocalTimeMismatch)
        }
    }
}

/// The time-dependent part of a review: rendered anew whenever the window asks.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub struct Timing {
    pub rows: Vec<Row>,
    pub notices: Vec<Notice>,
}

impl Timing {
    pub fn new(review: &Review, clock: &Clock) -> Self {
        let mut timing = Self::default();
        let deadline = match review.snapshot().schedule() {
            Schedule::Now {} => {
                timing
                    .rows
                    .push(Row::new("Send time", "Now, once approved", None));
                timing.rows.push(Row::new(
                    "Not sent after",
                    "15 minutes after approval",
                    None,
                ));
                None
            }
            Schedule::At {
                not_before,
                zone,
                local_wall_time,
                lateness_sec,
                hold_if_new_inbound,
            } => {
                let deliver_by = not_before + lateness_sec * 1000;
                timing.scheduled(clock, *not_before, zone);
                let latest = timing.deadline(clock, deliver_by, zone, *lateness_sec);
                timing.rows.push(Row::new(
                    "If a reply arrives first",
                    if *hold_if_new_inbound {
                        "The message is held for you"
                    } else {
                        "The message is still sent"
                    },
                    None,
                ));
                if !review.local_time_matches() {
                    timing.notices.push(Notice::warning(format!(
                        "The message gives its send time as {local_wall_time} in {zone}, but it \
                         would be sent at {}. Set the time again before you approve it.",
                        utc(*not_before)
                    )));
                }
                Some(latest)
            }
        };
        if let Some(local) = clock.here(review.expires_at()) {
            timing.rows.push(Row::new(
                "Approve before",
                local.date_time,
                Some(format!(
                    "{}, {}",
                    local.zone,
                    relative(review.expires_at(), clock.now())
                )),
            ));
        }
        timing.availability(review.scheduling(), deadline.as_deref());
        timing
    }

    fn scheduled(&mut self, clock: &Clock, not_before: u64, zone: &str) {
        let away = relative(not_before, clock.now());
        match Local::at(not_before, zone) {
            Some(local) => self.rows.push(Row::new(
                "Send time",
                local.date_time,
                Some(format!("{}, {away}", local.zone)),
            )),
            None => self
                .rows
                .push(Row::new("Send time", utc(not_before), Some(away))),
        }
        match clock.zone() {
            Some(here) if here.eq_ignore_ascii_case(zone) => {}
            Some(here) => {
                if let Some(local) = Local::at(not_before, here) {
                    self.rows.push(Row::new(
                        "On this computer",
                        local.date_time,
                        Some(local.zone),
                    ));
                }
            }
            None => self.notices.push(Notice::info(
                "This computer's time zone couldn't be read, so its times are shown in UTC.",
            )),
        }
        self.rows
            .push(Row::new("Exact instant", utc(not_before), None));
    }

    fn deadline(&mut self, clock: &Clock, deliver_by: u64, zone: &str, seconds: u64) -> String {
        let note = format!(
            "{} after the send time, {}",
            lateness(seconds),
            relative(deliver_by, clock.now())
        );
        let latest =
            Local::at(deliver_by, zone).map_or_else(|| utc(deliver_by), |local| local.date_time);
        self.rows
            .push(Row::new("Not sent after", latest.clone(), Some(note)));
        latest
    }

    fn availability(&mut self, status: Option<SchedulingStatus>, deadline: Option<&str>) {
        let moment = if deadline.is_some() {
            "at the send time"
        } else {
            "until the message is sent"
        };
        self.notices.push(Notice::info(match status.map(|status| status.mode) {
            Some(HubMode::Service) => format!(
                "The hub's computer must be awake and online, with the hub's service running, \
                 {moment}. Suspend or a power loss stops the send."
            ),
            _ => format!(
                "The hub's desktop must be awake, online and running DraftYak {moment}. A closed \
                 lid, an empty battery or suspend stops the send."
            ),
        }));
        self.notices.push(Notice::info(match deadline {
            Some(latest) => format!(
                "If it can't be sent by {latest}, it isn't sent late or right away. It needs a \
                 new approval."
            ),
            None => "If it can't be sent in time, it isn't sent late. It needs a new approval."
                .to_owned(),
        }));
        let Some(status) = status else {
            self.notices.push(Notice::warning(
                "The hub's scheduling status couldn't be read.",
            ));
            return;
        };
        if status.scheduler == SchedulerState::Unavailable {
            self.notices.push(Notice::warning(
                "The hub's scheduler isn't running. Scheduled messages can't be sent until it is.",
            ));
        }
        if status.sync_paused {
            self.notices.push(Notice::info(
                "Sync is paused. That doesn't stop an approved send.",
            ));
        }
    }
}

#[cfg(test)]
mod tests;
