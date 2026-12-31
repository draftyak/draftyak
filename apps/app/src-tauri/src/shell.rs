use std::sync::{Arc, Mutex, PoisonError, TryLockError};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Builder, Manager, Runtime, State, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    async_runtime::{self, JoinHandle},
    ipc::Channel,
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent},
};

use crate::{
    admin,
    approval::{desk::Desk, time::Clock},
    hub_api::{self, HubApi},
    hub_host::{Device, HubHost, HubPhase},
    trust::{HubStanding, NEEDS_NEXT_LAUNCH},
    window_security::{self, IsolationOrigin, MAIN_LABEL, TRUSTED_SCHEME},
};

mod backup;
mod pairing;
mod panels;
mod review;
mod screens;
mod setup;
mod small_windows;

pub use backup::Backups;
pub use pairing::PairingDoor;
pub use panels::{open_panel, open_panel_if_free, open_trusted};
pub use small_windows::ForgetDoor;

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

/// Room for a conversation beside the list, and for the whole first question.
const MAIN_SIZE: (f64, f64) = (1200.0, 820.0);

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
    let host = app.try_state::<Arc<HubHost>>().ok_or("SHELL_UNAVAILABLE")?;
    let mut snapshot = ShellSnapshot::of(&host);
    let door = app.try_state::<PairingDoor>();
    // The trust takes a device only once its hub has confirmed it.
    if snapshot.device == Device::None && door.is_some_and(|door| door.is_waiting()) {
        snapshot.device = Device::Unconfirmed;
    }
    Ok(snapshot)
}

/// Whether starting the hub again in this run of the app can only fail the same way.
fn needs_next_launch(hub: &HubPhase) -> bool {
    matches!(hub, HubPhase::Failed(code) if code == NEEDS_NEXT_LAUNCH)
}

#[tauri::command]
fn shell_retry<R: Runtime>(
    window: WebviewWindow<R>,
    host: State<'_, Arc<HubHost>>,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    if needs_next_launch(&host.state().hub) {
        window.app_handle().request_restart();
    } else {
        host.retry()?;
    }
    snapshot(window.app_handle())
}

/// Saves the choice of where the hub is and starts it. The same one again changes nothing. Once a hub
/// runs or knows this computer, the other one needs it forgotten first.
#[tauri::command]
async fn shell_select_mode<R: Runtime>(
    window: WebviewWindow<R>,
    mode: Mode,
) -> Result<ShellSnapshot, &'static str> {
    require_main(&window)?;
    setup::first_run(&window)?.select(mode).await?;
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

/// Registers the main window's commands. They answer once the app manages its [`HubHost`], and those
/// of the first run once it manages its [`crate::onboarding::FirstRun`].
pub fn configure<R: Runtime>(builder: Builder<R>, isolation: IsolationOrigin) -> Builder<R> {
    builder
        .manage(OpeningMain::default())
        .manage(Watch::default())
        .manage(backup::BackupWatch::default())
        .manage(Desk::default())
        .manage(HubApi::default())
        .manage(review::Asked::default())
        .invoke_handler(tauri::generate_handler![
            admin::door::admin_open,
            admin::door::slack_tokens_open,
            admin::removal_door::device_removal_open,
            backup::backup_choose,
            backup::backup_start,
            backup::backup_state,
            backup::backup_stop,
            backup::backup_watch,
            hub_api::hub_events,
            hub_api::hub_events_stop,
            hub_api::hub_request,
            pairing::shell_open_pairing,
            panels::panel_close,
            panels::panel_press,
            review::review_open,
            setup::shell_open_restore,
            setup::shell_open_setup,
            shell_retry,
            shell_select_mode,
            shell_state,
            shell_watch,
            small_windows::open_link,
            small_windows::shell_forget,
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

/// A window that shows only its own document, opens no other window and saves no file. It opens in the
/// middle of the primary screen or of the one that its position names, and a screen that is smaller
/// than `size` gives it what it has. Without a primary screen it needs [`screens::hold`] as well.
fn confined_window<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    label: &'static str,
    document: WebviewUrl,
    size: (f64, f64),
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    WebviewWindowBuilder::new(app, label, document)
        .inner_size(size.0, size.1)
        .prevent_overflow()
        .center()
        .use_https_scheme(true)
        .devtools(false)
        .on_navigation(move |url| window_security::may_navigate(label, url))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(refuse_download)
}

/// The main window's page was loaded again, or the window is gone.
fn main_page_ended<R: Runtime>(app: &AppHandle<R>) {
    app.state::<HubApi>().page_ended();
    app.state::<Watch>().replace(None);
    app.state::<backup::BackupWatch>().0.replace(None);
}

pub fn open_main<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<WebviewWindow<R>> {
    let directory = app.path().app_local_data_dir()?.join("webview/main");
    let document = WebviewUrl::App("index.html".into());
    let window = confined_window(app, MAIN_LABEL, document, MAIN_SIZE)
        .title("DraftYak")
        .data_directory(directory)
        .on_page_load(|window, load| {
            if matches!(load.event(), PageLoadEvent::Started) {
                main_page_ended(window.app_handle());
            }
        })
        .build()?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            main_page_ended(&handle);
        }
    });
    screens::hold(&window, MAIN_SIZE);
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

#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
