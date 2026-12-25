//! What the approval window can load: its fixed documents and the data of the one form on the
//! desk. The data is JSON that the page writes as text; no document is ever built from it.

use std::borrow::Cow;

use serde::Serialize;

pub const DOCUMENT: &str = "/index.html";
const STYLE: &str = "/review.css";
const SCRIPT: &str = "/review.js";
pub(crate) const REVIEW: &str = "/review.json";
pub(crate) const CLOCK: &str = "/clock.json";

/// Every path the window may load.
pub const PATHS: [&str; 5] = [DOCUMENT, STYLE, SCRIPT, REVIEW, CLOCK];

/// A content type and a body.
pub type Page = (&'static str, Cow<'static, [u8]>);

pub(crate) fn json(value: &impl Serialize) -> Option<Page> {
    let body = serde_json::to_vec(value).ok()?;
    Some(("application/json", Cow::Owned(body)))
}

/// One of the fixed documents.
pub(crate) fn document(path: &str) -> Option<Page> {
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
        _ => return None,
    };
    Some((mime, Cow::Borrowed(body)))
}
