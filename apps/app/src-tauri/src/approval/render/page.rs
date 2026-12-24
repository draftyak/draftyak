//! What the approval window can load: its fixed documents and the data of the one item on the
//! desk. The data is JSON that the page writes as text; no document is ever built from it.

use std::{
    borrow::Cow,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use serde::Serialize;

use super::{Moment, View};
use crate::approval::{
    snapshot::{Refusal, Review},
    time::Clock,
};

pub const DOCUMENT: &str = "/index.html";
const STYLE: &str = "/review.css";
const SCRIPT: &str = "/review.js";
const REVIEW: &str = "/review.json";
const CLOCK: &str = "/clock.json";

/// Every path the window may load.
pub const PATHS: [&str; 5] = [DOCUMENT, STYLE, SCRIPT, REVIEW, CLOCK];

/// A content type and a body.
pub type Page = (&'static str, Cow<'static, [u8]>);

#[derive(Clone, Default)]
enum Item {
    #[default]
    Empty,
    Refused(Refusal),
    Open {
        review: Arc<Review>,
        view: Arc<View>,
    },
}

/// The one item the approval window shows. Every change takes the next number, so neither the
/// window nor a confirmation made in it can mistake one item for another.
#[derive(Default)]
pub struct Desk(Mutex<(u64, Item)>);

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
enum Shown<'a> {
    Empty {
        serial: u64,
    },
    Refused {
        serial: u64,
        code: &'static str,
        text: &'static str,
    },
    Open {
        serial: u64,
        view: &'a View,
    },
}

#[derive(Serialize)]
struct Tick {
    serial: u64,
    #[serde(flatten)]
    moment: Option<Moment>,
}

fn json(value: &impl Serialize) -> Option<Page> {
    let body = serde_json::to_vec(value).ok()?;
    Some(("application/json", Cow::Owned(body)))
}

impl Desk {
    fn lock(&self) -> MutexGuard<'_, (u64, Item)> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn put(&self, item: Item) -> u64 {
        let mut desk = self.lock();
        desk.0 += 1;
        desk.1 = item;
        desk.0
    }

    /// Lays out a checked item, or the reason it can't be shown, and returns its number.
    pub fn show(&self, review: Result<Review, Refusal>, clock: &Clock) -> u64 {
        let item = review.and_then(|review| {
            Ok(Item::Open {
                view: Arc::new(View::new(&review, clock)?),
                review: Arc::new(review),
            })
        });
        self.put(item.unwrap_or_else(Item::Refused))
    }

    /// Clears the desk, for a window that has closed.
    pub fn clear(&self) -> u64 {
        self.put(Item::Empty)
    }

    /// The item on the desk and its number.
    pub fn current(&self) -> Option<(u64, Arc<Review>)> {
        match self.lock().clone() {
            (serial, Item::Open { review, .. }) => Some((serial, review)),
            _ => None,
        }
    }

    fn shown(&self) -> Option<Page> {
        let (serial, item) = self.lock().clone();
        json(&match &item {
            Item::Empty => Shown::Empty { serial },
            Item::Refused(refusal) => Shown::Refused {
                serial,
                code: refusal.code(),
                text: refusal.explanation(),
            },
            Item::Open { view, .. } => Shown::Open { serial, view },
        })
    }

    fn tick(&self, clock: &Clock) -> Option<Page> {
        let (serial, item) = self.lock().clone();
        let moment = match item {
            Item::Open { review, .. } => Some(Moment::new(&review, clock)),
            _ => None,
        };
        json(&Tick { serial, moment })
    }

    /// What is at one of [`PATHS`].
    pub fn page(&self, path: &str, clock: &Clock) -> Option<Page> {
        let (mime, body): (_, &'static [u8]) = match path {
            DOCUMENT => (
                "text/html; charset=utf-8",
                include_bytes!("../../../approval/index.html"),
            ),
            STYLE => (
                "text/css; charset=utf-8",
                include_bytes!("../../../approval/review.css"),
            ),
            SCRIPT => (
                "text/javascript; charset=utf-8",
                include_bytes!("../../../approval/review.js"),
            ),
            REVIEW => return self.shown(),
            CLOCK => return self.tick(clock),
            _ => return None,
        };
        Some((mime, Cow::Borrowed(body)))
    }
}

#[cfg(test)]
mod tests;
