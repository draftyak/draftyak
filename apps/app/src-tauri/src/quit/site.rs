//! The Quit window's own addresses: the page it shows now, with its style and script. No other window
//! can load them, and this one can go nowhere else. Its two buttons are addresses as well, so the
//! window needs no app command.

use std::borrow::Cow;
use std::sync::{Mutex, MutexGuard, PoisonError};

use super::flow::Page;
use super::page;

pub const LABEL: &str = "quit";
pub const SCHEME: &str = "quit";

/// How a request names this site, on every system.
const REQUESTED: &str = "quit://localhost";
/// How the window names it. WebView2 only knows the app's own schemes as host names.
const SHOWN: &str = if cfg!(windows) {
    "https://quit.localhost"
} else {
    REQUESTED
};

const STYLE: &str = include_str!("../../../quit/quit.css");
const SCRIPT: &str = include_str!("../../../quit/quit.js");

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Choice {
    Keep,
    QuitAnyway { page: u64 },
}

/// What becomes of an address the window is about to go to.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Go {
    Load,
    /// One of the buttons. The window stays on its page.
    Choose(Choice),
    Refuse,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Answer {
    pub status: u16,
    pub kind: &'static str,
    pub body: Cow<'static, [u8]>,
}

impl Answer {
    fn text(status: u16, kind: &'static str, body: &'static str) -> Self {
        Self {
            status,
            kind,
            body: Cow::Borrowed(body.as_bytes()),
        }
    }
}

/// An earlier page can neither be loaded nor chosen on again.
#[derive(Default)]
pub struct Site(Mutex<Option<(u64, String)>>);

impl Site {
    /// Puts this page in place of the one before, and returns its address for the window.
    pub fn show(&self, number: u64, content: &Page) -> String {
        *self.current() = Some((number, page::html(number, content)));
        format!("{SHOWN}/page/{number}")
    }

    /// `label` is the asking window's, as the app knows it, and `origins` what the request claims.
    pub fn answer<'a>(
        &self,
        label: &str,
        method: &str,
        address: &str,
        mut origins: impl Iterator<Item = &'a [u8]>,
    ) -> Answer {
        if label != LABEL || origins.any(|origin| origin != SHOWN.as_bytes()) {
            return Answer::text(403, "text/plain", "FORBIDDEN");
        }
        if method != "GET" {
            return Answer::text(405, "text/plain", "METHOD_NOT_ALLOWED");
        }
        match address.strip_prefix(REQUESTED) {
            Some("/quit.css") => Answer::text(200, "text/css; charset=utf-8", STYLE),
            Some("/quit.js") => Answer::text(200, "text/javascript; charset=utf-8", SCRIPT),
            Some(path) => match &*self.current() {
                Some((number, html)) if numbered(path, "/page/") == Some(*number) => Answer {
                    status: 200,
                    kind: "text/html; charset=utf-8",
                    body: Cow::Owned(html.clone().into_bytes()),
                },
                _ => Answer::text(404, "text/plain", "NOT_FOUND"),
            },
            None => Answer::text(404, "text/plain", "NOT_FOUND"),
        }
    }

    pub fn go(&self, address: &str) -> Go {
        let Some(path) = address.strip_prefix(SHOWN) else {
            return Go::Refuse;
        };
        // A form without fields still ends its address with a question mark.
        let button = path.strip_suffix('?').unwrap_or(path);
        if button == "/keep" {
            Go::Choose(Choice::Keep)
        } else if let Some(page) = numbered(button, "/quit/") {
            Go::Choose(Choice::QuitAnyway { page })
        } else if numbered(path, "/page/").is_some_and(|page| self.is_current(page)) {
            Go::Load
        } else {
            Go::Refuse
        }
    }

    fn is_current(&self, page: u64) -> bool {
        self.current()
            .as_ref()
            .is_some_and(|(number, _)| *number == page)
    }

    fn current(&self) -> MutexGuard<'_, Option<(u64, String)>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The number after `before`, written the one way this app writes it.
fn numbered(path: &str, before: &str) -> Option<u64> {
    let digits = path.strip_prefix(before)?;
    let number: u64 = digits.parse().ok()?;
    (digits == number.to_string()).then_some(number)
}
