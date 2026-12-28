//! Opening a web address outside the app. The owner is asked first, in the approval window, and
//! exactly the address that was shown there is opened.

pub mod host;
#[cfg(feature = "desktop")]
pub mod native;
#[cfg(any(feature = "desktop", test))]
pub mod question;

use std::fmt;

use url::{Host, Url};

use host::Site;

#[cfg(any(feature = "desktop", test))]
use crate::admin::extensions::WebAddress;

/// The page offers no longer link of a mail either.
pub const MAX_ADDRESS: usize = 4_096;
/// A module's page can name more than a link does.
#[cfg(any(feature = "desktop", test))]
const MAX_PAGE_ADDRESS: usize = 8_192;
/// Signs that the URL standard leaves in a query or a fragment although no address may hold them.
/// Some end a quoted argument, so they are encoded before anything is shown.
const UNSAFE_SIGNS: &str = "\"<>\\^`{|}";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AddressError {
    /// Not an absolute `http` or `https` address of a real host.
    Invalid,
    /// It carries a user name or a password.
    SignIn,
    TooLong,
    /// Not a host that this destination may have.
    OtherHost,
}

impl AddressError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "EXTERNAL_ADDRESS_INVALID",
            Self::SignIn => "EXTERNAL_ADDRESS_SIGN_IN",
            Self::TooLong => "EXTERNAL_ADDRESS_TOO_LONG",
            Self::OtherHost => "EXTERNAL_ADDRESS_OTHER_HOST",
        }
    }
}

/// A page outside that the app itself needs the owner to visit.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Purpose {
    GoogleSignIn,
}

impl Purpose {
    /// Every host that a page for this purpose can have.
    fn hosts(self) -> &'static [&'static str] {
        match self {
            Self::GoogleSignIn => &["accounts.google.com"],
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::GoogleSignIn => {
                "To connect a Gmail account, you sign in at Google in your browser and allow \
                 DraftYak there. DraftYak never sees your Google password."
            }
        }
    }
}

/// A checked web address in the one form that is shown and opened.
#[derive(Clone, Eq, PartialEq)]
pub struct Destination {
    address: Url,
    purpose: Option<Purpose>,
}

/// An address can hold a secret, such as a reset link, so it never reaches a log.
impl fmt::Debug for Destination {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Destination([redacted])")
    }
}

impl Destination {
    /// An address that somebody else wrote, such as a link in a mail.
    pub fn link(address: &str) -> Result<Self, AddressError> {
        Ok(Self {
            address: parse(address, MAX_ADDRESS)?,
            purpose: None,
        })
    }

    /// A page that an optional module opens once its operation is accepted.
    #[cfg(any(feature = "desktop", test))]
    pub fn page(address: &WebAddress) -> Result<Self, AddressError> {
        Ok(Self {
            address: parse(address.as_str(), MAX_PAGE_ADDRESS)?,
            purpose: None,
        })
    }

    /// One of the app's own destinations, on one of its exact hosts and always encrypted.
    pub fn own(purpose: Purpose, address: &str) -> Result<Self, AddressError> {
        let address = parse(address, MAX_ADDRESS)?;
        let listed = address
            .host_str()
            .is_some_and(|host| purpose.hosts().contains(&host));
        if !listed || address.scheme() != "https" || address.port().is_some() {
            return Err(AddressError::OtherHost);
        }
        Ok(Self {
            address,
            purpose: Some(purpose),
        })
    }

    pub fn address(&self) -> &str {
        self.address.as_str()
    }

    pub fn purpose(&self) -> Option<Purpose> {
        self.purpose
    }

    pub fn site(&self) -> Site {
        Site::of(&self.address)
    }
}

fn parse(address: &str, limit: usize) -> Result<Url, AddressError> {
    if address.len() > limit {
        return Err(AddressError::TooLong);
    }
    let absolute = address.split_once("://").is_some_and(|(scheme, _)| {
        scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")
    });
    // A parser would drop a line break without a word and read a backslash as a slash.
    if !absolute || address.chars().any(|ch| ch.is_control() || ch == '\\') {
        return Err(AddressError::Invalid);
    }
    let url = Url::parse(address).map_err(|_| AddressError::Invalid)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(AddressError::SignIn);
    }
    if let Some(Host::Domain(name)) = url.host()
        && !is_name(name)
    {
        return Err(AddressError::Invalid);
    }
    let text = encoded(url.as_str());
    if text.len() > limit {
        return Err(AddressError::TooLong);
    }
    // What is shown reads the same for the next parser, the browser's.
    match Url::parse(&text) {
        Ok(url) if url.as_str() == text => Ok(url),
        _ => Err(AddressError::Invalid),
    }
}

/// A name that DNS can hold. The URL standard allows far longer ones and signs such as a quote.
fn is_name(name: &str) -> bool {
    let name = name.strip_suffix('.').unwrap_or(name);
    name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && label
                    .bytes()
                    .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_'))
        })
}

fn encoded(address: &str) -> String {
    let mut text = String::with_capacity(address.len());
    for ch in address.chars() {
        if UNSAFE_SIGNS.contains(ch) {
            text.push_str(&format!("%{:02X}", u32::from(ch)));
        } else {
            text.push(ch);
        }
    }
    text
}

/// A link of a mail as the page may name it: by its message and its place there, with the host that
/// the page showed. An address from the page is never taken.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MailLink {
    message: String,
    link: u32,
    host: String,
}

impl MailLink {
    pub const INVALID: &'static str = "EXTERNAL_LINK_INVALID";
    /// The hub has no answer yet to the question which address a link of a mail has.
    pub const UNKNOWN: &'static str = "EXTERNAL_LINK_UNKNOWN";
    pub const OTHER_HOST: &'static str = "EXTERNAL_LINK_CHANGED";

    pub fn new(message: String, link: u32, host: String) -> Result<Self, &'static str> {
        let is_id = message.len() == 26
            && message.starts_with(|first| matches!(first, '0'..='7'))
            && message
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'A'..=b'Z') && !b"ILOU".contains(&byte));
        let shown = Destination::link(&format!("https://{host}/"));
        if is_id && link > 0 && shown.is_ok_and(|shown| shown.site().ascii == host) {
            Ok(Self {
                message,
                link,
                host,
            })
        } else {
            Err(Self::INVALID)
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn link(&self) -> u32 {
        self.link
    }

    /// Where the hub says this link goes. It must be the host that the owner saw on the page.
    pub fn destination(&self, address: &str) -> Result<Destination, &'static str> {
        let destination = Destination::link(address).map_err(AddressError::code)?;
        if destination.site().ascii == self.host {
            Ok(destination)
        } else {
            Err(Self::OTHER_HOST)
        }
    }
}

#[cfg(test)]
mod tests;
