//! What one start of the app asks for, and how a further start passes that on to the running app.

use std::ffi::OsString;
use std::fmt;
use std::sync::{Mutex, PoisonError};

use zeroize::Zeroizing;

use crate::autostart::launch::{How, MINIMIZED};
use crate::profile::{ProfileChoice, selection::select_native_profile};

#[cfg(feature = "desktop")]
#[path = "instance/desktop.rs"]
pub(crate) mod desktop;

const LINK_SCHEME: &str = "draftyak:";
const LINK_START: &str = "draftyak://pair#";
const CODE_PREFIX: &str = "draftyak-pair:v1:";
const MAX_CODE_BYTES: usize = 1000;
/// A code or its whole link as somebody copied it, with a little room for spaces around it.
pub const LONGEST_COPY: usize = MAX_CODE_BYTES + 50;
// `--profile`, its name and a link. One more shows that there are too many.
const MAX_ARGUMENTS: usize = 3;

const MESSAGE_VERSION: u8 = 1;
const SHOW: u8 = 0;
const PAIR: u8 = 1;
const QUIET: u8 = 2;
const CLOSE: u8 = 3;

/// Fixed and without the refused text, because that may be a pairing code.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LaunchRefused;

/// The code of a `draftyak://pair` link. It is checked for its form only: the pairing screen
/// decodes it, and nothing connects before the owner agrees there.
pub struct PairingLink(Zeroizing<String>);

impl PairingLink {
    pub fn parse(link: &str) -> Result<Self, LaunchRefused> {
        Self::from_code(link.strip_prefix(LINK_START).ok_or(LaunchRefused)?)
    }

    /// A code, or its whole link, that the owner copied.
    pub fn from_copy(text: &str) -> Result<Self, LaunchRefused> {
        let text = text.trim();
        Self::from_code(text.strip_prefix(LINK_START).unwrap_or(text))
    }

    fn from_code(code: &str) -> Result<Self, LaunchRefused> {
        let payload = code.strip_prefix(CODE_PREFIX).ok_or(LaunchRefused)?;
        let base64url = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
        if code.len() > MAX_CODE_BYTES || payload.is_empty() || !payload.bytes().all(base64url) {
            return Err(LaunchRefused);
        }
        Ok(Self(Zeroizing::new(code.to_owned())))
    }

    pub fn code(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for PairingLink {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("PairingLink(..)")
    }
}

#[derive(Debug)]
pub enum LaunchRequest {
    Show,
    Pair(PairingLink),
    /// Only the tray, which an app that already runs has.
    Quiet,
    /// End the app, and with it its hub, without asking its owner.
    Close,
}

impl LaunchRequest {
    /// A link needs the owner, so it opens the window also in a quiet start. A shutdown pairs
    /// nothing.
    fn new(how: How, link: Option<PairingLink>) -> Self {
        match (how, link) {
            (How::ShutdownHub, _) => Self::Close,
            (How::Normally | How::Minimized, Some(link)) => Self::Pair(link),
            (How::Minimized, None) => Self::Quiet,
            (How::Normally, None) => Self::Show,
        }
    }

    pub fn encode(&self) -> Zeroizing<Vec<u8>> {
        let (kind, code) = match self {
            Self::Show => (SHOW, ""),
            Self::Pair(link) => (PAIR, link.code()),
            Self::Quiet => (QUIET, ""),
            Self::Close => (CLOSE, ""),
        };
        let mut message = Zeroizing::new(Vec::with_capacity(2 + code.len()));
        message.extend_from_slice(&[MESSAGE_VERSION, kind]);
        message.extend_from_slice(code.as_bytes());
        message
    }

    pub fn decode(message: &[u8]) -> Result<Self, LaunchRefused> {
        match message {
            [MESSAGE_VERSION, SHOW] => Ok(Self::Show),
            [MESSAGE_VERSION, QUIET] => Ok(Self::Quiet),
            [MESSAGE_VERSION, CLOSE] => Ok(Self::Close),
            [MESSAGE_VERSION, PAIR, code @ ..] => {
                let code = std::str::from_utf8(code).map_err(|_| LaunchRefused)?;
                PairingLink::from_code(code).map(Self::Pair)
            }
            _ => Err(LaunchRefused),
        }
    }
}

#[derive(Debug)]
pub struct Launch {
    pub profile: ProfileChoice,
    pub request: LaunchRequest,
}

impl Launch {
    /// Reads what [`split`](crate::autostart::launch::split) leaves of the arguments. Only
    /// `--profile <name>` and a pairing link are known, each at most once and in this order.
    pub fn from_arguments(
        how: How,
        arguments: impl IntoIterator<Item = OsString>,
    ) -> Result<Self, LaunchRefused> {
        let mut arguments: Vec<_> = arguments.into_iter().take(MAX_ARGUMENTS + 1).collect();
        let link = match arguments.pop_if(|last| is_link(last)) {
            None => None,
            Some(link) => {
                let link = Zeroizing::new(link.into_string().map_err(|_| LaunchRefused)?);
                Some(PairingLink::parse(&link)?)
            }
        };
        let profile = select_native_profile(arguments).map_err(|_| LaunchRefused)?;
        let request = LaunchRequest::new(how, link);
        Ok(Self { profile, request })
    }

    /// Whether this start stays in the tray.
    pub fn is_quiet(&self) -> bool {
        matches!(self.request, LaunchRequest::Quiet)
    }
}

/// The arguments for a start that takes the place of this one: the same profile, without the link
/// that this start came with, and with the window unless it is `quiet`.
pub(crate) fn again(mut arguments: Vec<OsString>, quiet: bool) -> Vec<OsString> {
    arguments.retain(|argument| argument != MINIMIZED && !is_link(argument));
    arguments.extend(quiet.then(|| MINIMIZED.into()));
    arguments
}

fn is_link(argument: &OsString) -> bool {
    argument
        .as_encoded_bytes()
        .starts_with(LINK_SCHEME.as_bytes())
}

/// The newest pairing link, kept away from the web view until the pairing screen takes it.
#[derive(Default)]
pub struct PendingLink(Mutex<Option<PairingLink>>);

impl PendingLink {
    pub fn put(&self, link: PairingLink) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(link);
    }

    /// Keeps a link that couldn't be shown for the next time somebody asks, unless a newer one came.
    pub fn put_back(&self, link: PairingLink) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert(link);
    }

    pub fn take(&self) -> Option<PairingLink> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

#[cfg(test)]
#[path = "instance/tests.rs"]
mod tests;
