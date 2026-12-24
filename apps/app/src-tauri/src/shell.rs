use std::sync::{Mutex, TryLockError};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Builder, Manager, Runtime, State, Url, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    webview::{DownloadEvent, NewWindowResponse},
};

use crate::{
    approval::{
        render::page::{DOCUMENT, Desk},
        snapshot::{Refusal, Review},
        time::Clock,
    },
    window_security::{self, IsolationOrigin, MAIN_LABEL, TRUSTED_LABEL, TRUSTED_SCHEME},
};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Hub,
    Connect,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
pub struct ShellSnapshot {
    mode: Option<Mode>,
}

#[derive(Default)]
struct ShellState(Mutex<ShellSnapshot>);

/// Held while the main window opens, because Tauri knows a window only once it is there.
#[derive(Default)]
pub(crate) struct OpeningMain(pub(crate) Mutex<()>);

fn require_main<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "SHELL_UNAVAILABLE")?;
    if window_security::may_navigate(window.label(), &url) && window.label() == MAIN_LABEL {
        Ok(())
    } else {
        Err("SHELL_FORBIDDEN")
    }
}

#[tauri::command]
fn shell_state<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, ShellState>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    state
        .inner()
        .0
        .lock()
        .map(|snapshot| *snapshot)
        .map_err(|_| "SHELL_UNAVAILABLE")
}

#[tauri::command]
fn shell_select_mode<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, ShellState>,
    mode: Mode,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    let mut snapshot = state.inner().0.lock().map_err(|_| "SHELL_UNAVAILABLE")?;
    snapshot.mode = Some(mode);
    Ok(*snapshot)
}

/// Registers the mode choice, which lives only as long as the process. Choosing starts no hub and
/// no connection.
pub fn configure<R: Runtime>(builder: Builder<R>, isolation: IsolationOrigin) -> Builder<R> {
    builder
        .manage(ShellState::default())
        .manage(OpeningMain::default())
        .manage(Desk::default())
        .invoke_handler(tauri::generate_handler![shell_state, shell_select_mode])
        .register_uri_scheme_protocol(TRUSTED_SCHEME, move |context, request| {
            window_security::trusted_response(
                context.webview_label(),
                request,
                &isolation,
                &context.app_handle().state::<Desk>(),
                &Clock::system(),
            )
        })
}

fn refuse_download<R: Runtime>(_: Webview<R>, _: DownloadEvent<'_>) -> bool {
    false
}

/// A window that shows only its own document, opens no other window and saves no file.
fn confined_window<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    label: &'static str,
    document: WebviewUrl,
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    WebviewWindowBuilder::new(app, label, document)
        .use_https_scheme(true)
        .devtools(false)
        .on_navigation(move |url| window_security::may_navigate(label, url))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(refuse_download)
}

pub fn open_main<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    let directory = app.path().app_local_data_dir()?.join("webview/main");
    confined_window(app, MAIN_LABEL, WebviewUrl::App("index.html".into()))
        .title("DraftYak")
        .data_directory(directory)
        .build()
}

/// Opens the main window unless it is there or on its way. For the event loop's thread, which can't
/// wait here: another thread that opens the window needs it.
pub fn open_main_once<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let opening = app.state::<OpeningMain>();
    let _opening = match opening.0.try_lock() {
        Ok(held) => held,
        Err(TryLockError::Poisoned(held)) => held.into_inner(),
        Err(TryLockError::WouldBlock) => return Ok(()),
    };
    if app.get_webview_window(MAIN_LABEL).is_none() {
        open_main(app)?;
    }
    Ok(())
}

fn trusted_document() -> Url {
    format!("{}{DOCUMENT}", window_security::trusted_origin())
        .parse()
        .expect("fixed trusted document URL")
}

/// Shows a checked item, or why it can't be shown, in the approval window. Native code calls this
/// with what it fetched itself, one item at a time and not from a synchronous command or an event
/// handler: opening a window there hangs on Windows.
pub fn show_review<R: Runtime>(
    app: &AppHandle<R>,
    review: Result<Review, Refusal>,
) -> tauri::Result<WebviewWindow<R>> {
    app.state::<Desk>().show(review, &Clock::system());
    let Some(window) = app.get_webview_window(TRUSTED_LABEL) else {
        return open_trusted(app);
    };
    window.navigate(trusted_document())?;
    window.unminimize()?;
    window.set_focus()?;
    Ok(window)
}

/// The separate review window. It has no commands, and only native code can open it.
pub fn open_trusted<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    let url = trusted_document();
    let directory = app.path().app_cache_dir()?.join("webview/approval");
    let window = confined_window(app, TRUSTED_LABEL, WebviewUrl::External(url))
        .title("DraftYak review")
        .incognito(true)
        .data_directory(directory)
        .build()?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            handle.state::<Desk>().clear();
        }
    });
    Ok(window)
}

#[cfg(all(test, windows, feature = "native-engine-tests"))]
mod native_engine_tests;
#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
