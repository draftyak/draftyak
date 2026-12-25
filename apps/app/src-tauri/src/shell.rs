use std::sync::{Arc, Mutex, PoisonError, TryLockError};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Builder, Manager, Runtime, State, Url, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    async_runtime::{self, JoinHandle},
    ipc::Channel,
    webview::{DownloadEvent, NewWindowResponse},
};

use crate::{
    approval::{
        render::page::{DOCUMENT, Desk},
        snapshot::{Refusal, Review},
        time::Clock,
    },
    hub_host::{Device, HubHost, HubPhase},
    trust::HubStanding,
    window_security::{self, IsolationOrigin, MAIN_LABEL, TRUSTED_LABEL, TRUSTED_SCHEME},
};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Hub,
    Connect,
}

/// All that the main window's page learns about the hub.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ShellSnapshot {
    mode: Option<Mode>,
    hub: &'static str,
    code: Option<String>,
    device: Device,
}

impl ShellSnapshot {
    pub(crate) fn of(host: &HubHost) -> Self {
        let (state, device) = (host.state(), host.device());
        let (hub, code) = match state.hub {
            HubPhase::Off => ("off", None),
            HubPhase::Starting => ("starting", None),
            HubPhase::Opening => ("opening", None),
            HubPhase::Ready => ("ready", None),
            HubPhase::Waiting => ("waiting", None),
            HubPhase::Failed(code) => ("failed", Some(code)),
        };
        let locked = match state.standing {
            HubStanding::Unavailable(error) if device == Device::Locked => Some(error.code()),
            _ => None,
        };
        Self {
            mode: state.mode,
            hub,
            code: code.or_else(|| locked.map(str::to_owned)),
            device,
        }
    }
}

/// Held while the main window opens, because Tauri knows a window only once it is there.
#[derive(Default)]
pub(crate) struct OpeningMain(pub(crate) Mutex<()>);

/// The one page that hears of changes. A page that asks again takes the place of the one before.
#[derive(Default)]
struct Watch(Mutex<Option<JoinHandle<()>>>);

impl Watch {
    fn replace(&self, next: Option<JoinHandle<()>>) {
        let mut watch = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(last) = std::mem::replace(&mut *watch, next) {
            last.abort();
        }
    }
}

/// Every command of the main window starts with this. The permission files name the window too.
pub(crate) fn require_main<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), &'static str> {
    let url = window.url().map_err(|_| "SHELL_UNAVAILABLE")?;
    if window_security::may_navigate(window.label(), &url) && window.label() == MAIN_LABEL {
        Ok(())
    } else {
        Err("SHELL_FORBIDDEN")
    }
}

fn snapshot<R: Runtime>(app: &AppHandle<R>) -> Result<ShellSnapshot, &'static str> {
    app.try_state::<Arc<HubHost>>()
        .map(|host| ShellSnapshot::of(&host))
        .ok_or("SHELL_UNAVAILABLE")
}

#[tauri::command]
fn shell_retry<R: Runtime>(
    window: WebviewWindow<R>,
    host: State<'_, Arc<HubHost>>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    host.retry()?;
    snapshot(window.app_handle())
}

/// Takes the first choice. The same one again changes nothing.
#[tauri::command]
fn shell_select_mode<R: Runtime>(
    window: WebviewWindow<R>,
    host: State<'_, Arc<HubHost>>,
    mode: Mode,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    if host.state().mode != Some(mode) {
        host.start(mode)?;
    }
    snapshot(window.app_handle())
}

#[tauri::command]
fn shell_state<R: Runtime>(window: WebviewWindow<R>) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    snapshot(window.app_handle())
}

/// Sends an empty message after each change that follows this answer.
#[tauri::command]
fn shell_watch<R: Runtime>(
    window: WebviewWindow<R>,
    host: State<'_, Arc<HubHost>>,
    watch: State<'_, Watch>,
    channel: Channel<()>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    let mut changes = host.watch();
    watch.replace(Some(async_runtime::spawn(async move {
        while changes.changed().await.is_ok() && channel.send(()).is_ok() {}
    })));
    snapshot(window.app_handle())
}

/// Registers the main window's commands. They answer once the app manages its [`HubHost`].
pub fn configure<R: Runtime>(builder: Builder<R>, isolation: IsolationOrigin) -> Builder<R> {
    builder
        .manage(OpeningMain::default())
        .manage(Watch::default())
        .manage(Desk::default())
        .invoke_handler(tauri::generate_handler![
            shell_retry,
            shell_select_mode,
            shell_state,
            shell_watch,
        ])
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
    let window = confined_window(app, MAIN_LABEL, WebviewUrl::App("index.html".into()))
        .title("DraftYak")
        .data_directory(directory)
        .build()?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            handle.state::<Watch>().replace(None);
        }
    });
    Ok(window)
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
