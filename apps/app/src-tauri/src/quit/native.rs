//! The Quit window on this system, and the end of the app.

use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use tauri::http::{self, header};
use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Builder, Manager, Runtime, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

use super::QuitScreen;
use super::flow::Page;
use super::site::{Choice, Go, LABEL, SCHEME, Site};
use crate::startup::InTheTray;
use crate::tray::native::{keep_reachable, log, resident};
use crate::window_security::{IsolationOrigin, private_directory};

const QUIT_WINDOW_UNAVAILABLE: &str = "QUIT_WINDOW_UNAVAILABLE";
const GONE_WAIT: Duration = Duration::from_secs(5);
const LOOK_AGAIN: Duration = Duration::from_millis(20);

/// Serves the Quit window's own addresses, before any window exists.
pub(crate) fn serve<R: Runtime>(
    builder: Builder<R>,
    isolation: &IsolationOrigin,
    site: Arc<Site>,
) -> Builder<R> {
    // The app's own policy, but this window's two buttons are forms to its own addresses. Of a
    // directive given twice, the first counts.
    let policy = format!("form-action 'self'; {}", isolation.csp());
    builder.register_uri_scheme_protocol(SCHEME, move |context, request| {
        let origins = request.headers().get_all(header::ORIGIN).iter();
        let answer = site.answer(
            context.webview_label(),
            request.method().as_str(),
            &request.uri().to_string(),
            origins.map(header::HeaderValue::as_bytes),
        );
        http::Response::builder()
            .status(answer.status)
            .header(header::CONTENT_TYPE, answer.kind)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::CONTENT_SECURITY_POLICY, &policy)
            .header("X-Content-Type-Options", "nosniff")
            .header("Referrer-Policy", "no-referrer")
            .header("Cross-Origin-Resource-Policy", "same-origin")
            .body(answer.body)
            .expect("fixed response headers")
    })
}

pub(crate) struct Screen<R: Runtime> {
    app: AppHandle<R>,
    site: Arc<Site>,
}

impl<R: Runtime> Screen<R> {
    pub(crate) fn new(app: AppHandle<R>, site: Arc<Site>) -> Self {
        Self { app, site }
    }

    fn open(&self, page: u64, address: Url) -> tauri::Result<()> {
        let kept = self.app.path().app_cache_dir()?.join("webview/quit");
        let (site, app) = (self.site.clone(), self.app.clone());
        let window = WebviewWindowBuilder::new(&self.app, LABEL, WebviewUrl::External(address))
            .title("Quit DraftYak?")
            .inner_size(680.0, 520.0)
            .center()
            .use_https_scheme(true)
            .devtools(false)
            .incognito(true)
            .data_directory(private_directory(kept, page))
            .on_navigation(move |address| match site.go(address.as_str()) {
                Go::Load => true,
                Go::Choose(choice) => {
                    choose(&app, choice);
                    false
                }
                Go::Refuse => false,
            })
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build()?;
        let app = self.app.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                choose(&app, Choice::Keep);
            }
        });
        Ok(())
    }

    /// Waits for at most five seconds.
    fn wait_until(&self, done: impl Fn(&AppHandle<R>) -> bool) {
        let by = Instant::now() + GONE_WAIT;
        while !done(&self.app) && Instant::now() < by {
            thread::sleep(LOOK_AGAIN);
        }
    }

    /// WebView2 keeps a window's data folder open until its webview is destroyed.
    fn close_all(&self) {
        self.wait_until(|app| {
            let windows = app.webview_windows();
            for window in windows.values() {
                let _ = window.destroy();
            }
            windows.is_empty()
        });
    }
}

fn choose<R: Runtime>(app: &AppHandle<R>, choice: Choice) {
    if let Some(resident) = resident(app) {
        resident.quit.choose(choice);
    }
}

impl<R: Runtime> QuitScreen for Screen<R> {
    fn show(&mut self, page: u64, content: &Page) -> bool {
        let shown = Url::parse(&self.site.show(page, content)).is_ok_and(|address| {
            match self.app.get_webview_window(LABEL) {
                Some(window) => window.navigate(address),
                None => self.open(page, address),
            }
            .is_ok()
        });
        if !shown {
            log(QUIT_WINDOW_UNAVAILABLE);
        }
        shown
    }

    fn focus(&mut self) {
        if let Some(window) = self.app.get_webview_window(LABEL) {
            let _ = window.unminimize().and_then(|()| window.set_focus());
        }
    }

    fn close(&mut self) {
        keep_reachable(&self.app);
        if let Some(window) = self.app.get_webview_window(LABEL) {
            let _ = window.destroy();
            // Its label is free for the next Quit only once it is gone.
            self.wait_until(|app| app.get_webview_window(LABEL).is_none());
        }
    }

    fn exit(&mut self, certain: bool) {
        self.close_all();
        self.app.exit(i32::from(!certain));
    }

    fn restart(&mut self) {
        let main = crate::window_security::MAIN_LABEL;
        let window = self.app.get_webview_window(main);
        if window.is_none_or(|window| window.is_minimized().unwrap_or(false)) {
            self.app.manage(InTheTray);
        }
        self.close_all();
        self.app.request_restart();
    }
}
