use std::borrow::Cow;
use std::path::PathBuf;

use tauri::{
    Context, Runtime, Url, http,
    utils::config::{Csp, FrontendDist},
};

use crate::approval::{
    desk::Desk,
    render::page::{DOCUMENT, PATHS},
    time::Clock,
};

pub const MAIN_LABEL: &str = "main";
pub const TRUSTED_LABEL: &str = "approval";
pub const TRUSTED_SCHEME: &str = "approval";
/// Where a page sends its commands, on every system.
const IPC: &str = "ipc: https://ipc.localhost";
// The exact style injected by Tauri 2.12.4 to hide its isolation iframe.
const ISOLATION_STYLE: &str = "'sha256-YEercZJImS+vUX2bz7vkQ0aA4rtBIPLuCEWz+yraQ/g='";

#[derive(Clone)]
pub struct IsolationOrigin(String);

impl IsolationOrigin {
    fn from_schema(schema: &str) -> Result<Self, &'static str> {
        if schema.is_empty()
            || !schema.starts_with(|c: char| c.is_ascii_lowercase())
            || !schema
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err("DESKTOP_ISOLATION_REQUIRED");
        }
        Ok(Self(platform_origin(schema)))
    }

    fn policy(&self, images: &str, connections: &str) -> String {
        format!(
            "default-src 'none'; script-src 'self'; style-src 'self' {ISOLATION_STYLE}; \
             img-src {images}; connect-src {connections}; \
             frame-src {}; child-src {}; worker-src 'none'; object-src 'none'; \
             base-uri 'none'; form-action 'none'; frame-ancestors 'none'; \
             require-trusted-types-for 'script'; trusted-types 'none'",
            self.0, self.0
        )
    }

    pub fn csp(&self) -> String {
        self.policy("'self'", IPC)
    }

    /// The approval window loads its data from its own origin and reaches the app's commands, of
    /// which it has two.
    pub fn trusted_csp(&self) -> String {
        self.policy("'none'", &format!("'self' {IPC}"))
    }
}

/// Installs the content policy, with the isolation frame's origin taken from the compiled context.
/// A context without compiled isolation, or with a looser setup, is refused.
pub fn prepare_context<R: Runtime>(
    context: &mut Context<R>,
) -> Result<IsolationOrigin, &'static str> {
    if !context.config().app.security.freeze_prototype
        || context.config().app.with_global_tauri
        || context.config().build.dev_url.is_some()
        || !context.config().app.windows.is_empty()
        || matches!(
            context.config().build.frontend_dist.as_ref(),
            Some(FrontendDist::Url(_))
        )
    {
        return Err("DESKTOP_SECURITY_CONFIGURATION");
    }
    let isolation = match context.pattern() {
        tauri::Pattern::Isolation { schema, .. } => IsolationOrigin::from_schema(schema)?,
        _ => return Err("DESKTOP_ISOLATION_REQUIRED"),
    };
    let policy = Some(Csp::Policy(isolation.csp()));
    context.config_mut().app.security.csp = policy.clone();
    context.config_mut().app.security.dev_csp = policy;
    Ok(isolation)
}

fn platform_origin(scheme: &str) -> String {
    if cfg!(windows) {
        format!("https://{scheme}.localhost")
    } else {
        format!("{scheme}://localhost")
    }
}

pub fn main_origin() -> String {
    platform_origin("tauri")
}

pub fn trusted_origin() -> String {
    platform_origin(TRUSTED_SCHEME)
}

/// Where the runtime says a request to the review scheme goes. Unlike the page's own origin, it is
/// the same on every system.
pub fn trusted_address() -> String {
    format!("{TRUSTED_SCHEME}://localhost")
}

/// The folder of a private window. On Linux the toolkit serves this app's own addresses to a private
/// window only if no window had its folder before, so there each `opening` gets one of its own.
pub fn private_directory(kept: PathBuf, opening: u64) -> PathBuf {
    if cfg!(target_os = "linux") {
        kept.join(opening.to_string())
    } else {
        kept
    }
}

fn document_at(url: &Url, origin: &str, paths: &[&str]) -> bool {
    let Ok(expected) = Url::parse(origin) else {
        return false;
    };
    url.scheme() == expected.scheme()
        && url.host_str() == expected.host_str()
        && url.port() == expected.port()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && paths.contains(&url.path())
}

// Tauri opens the main window at the bare origin. With a scheme of its own, as on macOS and Linux,
// that address has no path at all.
fn main_document_at(url: &Url, origin: &str) -> bool {
    document_at(url, origin, &["", "/", "/index.html"])
}

pub fn may_navigate(label: &str, url: &Url) -> bool {
    match label {
        MAIN_LABEL => main_document_at(url, &main_origin()),
        TRUSTED_LABEL => document_at(url, &trusted_origin(), &[DOCUMENT]),
        _ => false,
    }
}

/// Answers the review window's own scheme. `label` comes from the runtime, never from the request.
pub fn trusted_response(
    label: &str,
    request: http::Request<Vec<u8>>,
    isolation: &IsolationOrigin,
    desk: &Desk,
    clock: &Clock,
) -> http::Response<Cow<'static, [u8]>> {
    use http::{Method, StatusCode, header};
    let url = Url::parse(&request.uri().to_string()).ok();
    let path = request.uri().path();
    let allowed = label == TRUSTED_LABEL
        && url.as_ref().is_some_and(|url| {
            document_at(url, &trusted_address(), &PATHS) && url.fragment().is_none()
        })
        && request.uri().query().is_none()
        && PATHS.contains(&path)
        && request
            .headers()
            .get_all(header::ORIGIN)
            .iter()
            .all(|value| value.to_str().is_ok_and(|value| value == trusted_origin()));
    let refused = |status, body: &'static [u8]| (status, "text/plain", Cow::Borrowed(body));
    let (status, mime, body) = if !allowed {
        refused(StatusCode::FORBIDDEN, b"FORBIDDEN")
    } else if request.method() != Method::GET {
        refused(StatusCode::METHOD_NOT_ALLOWED, b"METHOD_NOT_ALLOWED")
    } else if let Some((mime, body)) = desk.page(path, clock) {
        (StatusCode::OK, mime, body)
    } else {
        refused(StatusCode::INTERNAL_SERVER_ERROR, b"UNAVAILABLE")
    };
    http::Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, isolation.trusted_csp())
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .body(body)
        .expect("fixed trusted response headers")
}

#[cfg(test)]
mod tests;
