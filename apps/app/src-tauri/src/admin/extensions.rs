//! The one place where the app calls an optional module. A module adds operation kinds: it says
//! what the approval window shows for them, and it may go on once the hub has accepted one. The
//! app does everything outside the module, and gives it no more than [`Reach`].

use std::{fmt, pin::Pin, time::Duration};

use draftyak_transport::device_request::RawAnswer;
use serde_json::Value;
use url::Url;

use crate::approval::panel::Fact;

pub type Later<T> = Pin<Box<dyn Future<Output = T> + Send>>;

pub trait Extension: Send + Sync {
    /// The operation kinds that only this module handles.
    fn kinds(&self) -> &'static [&'static str];

    /// The title and the facts for one operation, or the code of a refusal. The subject's digest
    /// is already checked. Text in it is untrusted: it goes through
    /// [`Text::line`](crate::approval::render::text::Text::line), and an address through
    /// [`person`](crate::approval::render::people::person).
    fn review(
        &self,
        kind: &str,
        subject: &Value,
    ) -> Result<(&'static str, Vec<Fact>), &'static str>;

    /// What follows an accepted operation. The app calls it once for each `op`, with the subject
    /// that was shown, and runs it to its end even when every window closes. The kind isn't
    /// passed: a module tells its kinds apart by the subject, and answers `Ok` where nothing
    /// follows.
    fn after(&self, op: String, subject: Value, reach: Reach) -> Later<Result<(), Failure>>;
}

/// Every module of this app. The app calls this once and keeps the list, because a module may
/// remember which operations it has handled.
pub fn all() -> Vec<Box<dyn Extension>> {
    Vec::new()
}

pub const KIND_UNKNOWN: &str = "OPERATION_KIND_UNKNOWN";
pub const KIND_AMBIGUOUS: &str = "OPERATION_KIND_AMBIGUOUS";

/// The module that handles `kind`. Without one, or with two of them, the code of a refusal.
pub fn find<'a>(
    extensions: &'a [Box<dyn Extension>],
    kind: &str,
) -> Result<&'a dyn Extension, &'static str> {
    let mut handling = extensions
        .iter()
        .filter(|extension| extension.kinds().contains(&kind));
    match (handling.next(), handling.next()) {
        (Some(extension), None) => Ok(extension.as_ref()),
        (Some(_), Some(_)) => Err(KIND_AMBIGUOUS),
        (None, _) => Err(KIND_UNKNOWN),
    }
}

/// Everything a module can reach after an accepted operation.
pub struct Reach {
    /// One GET of a path under `/device/v1/`, on the pinned connection of the device that
    /// approved. Gives the hub's answer unchecked, or nothing when there was no whole one.
    pub read: Box<dyn Fn(String) -> Later<Option<RawAnswer>> + Send + Sync>,
    pub pause: Box<dyn Fn(Duration) -> Later<()> + Send + Sync>,
    /// Shows the address's real host, then opens it in the system's browser. True once that
    /// started. An operation opens one page at most.
    pub open: Box<dyn FnOnce(WebAddress) -> Later<bool> + Send>,
}

/// Why a module stopped, for the main window. Both texts are the module's own, so neither can
/// hold an address or an answer of the hub.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    pub sentence: &'static str,
}

const MAX_ADDRESS: usize = 8_192;

/// An address that a module may open: https on the default port, without a user or a fragment. It
/// is kept as the parser writes it, so the host that is shown is the one that opens.
#[derive(Clone, Eq, PartialEq)]
pub struct WebAddress(Url);

impl WebAddress {
    pub fn new(text: &str) -> Option<Self> {
        // The parser drops line breaks and spaces, and turns other letters into ASCII ones.
        if text.len() > MAX_ADDRESS || !text.bytes().all(|byte| byte.is_ascii_graphic()) {
            return None;
        }
        let url = Url::parse(text).ok()?;
        // The parser takes a quote in a name. A browser whose registered command quotes the
        // address would lose it and open another name.
        let named = url
            .host_str()?
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-_[]:".contains(&byte));
        let plain = named
            && url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.fragment().is_none()
            && url.as_str().len() <= MAX_ADDRESS;
        plain.then_some(Self(url))
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    /// In the ASCII form that the network uses.
    pub fn host(&self) -> &str {
        self.0.host_str().unwrap_or_default()
    }
}

/// The query can name a person, so no log gets the address.
impl fmt::Debug for WebAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WebAddress([redacted])")
    }
}

#[cfg(test)]
mod tests;
