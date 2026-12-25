//! The host in the running app: made once for the profile this app holds, and wired to its tray.

use std::error::Error;
use std::sync::Arc;
use std::time::Duration;

use draftyak_transport::key_store::NativeProfileScope;
use tauri::{AppHandle, Manager, Runtime};

use super::{HubHost, Parts};
use crate::device_store::DeviceStore;
use crate::profile::ProfileChoice;
use crate::quit::site::Site;
use crate::sidecar::{self, Policy, StartMaterialUnavailable};
use crate::tray;
use crate::tray::hub::HubEvents;

const UNAVAILABLE: &str = "HUB_HOST_UNAVAILABLE";
const ASK_AGAIN: Duration = Duration::from_secs(30);

/// Before the main window opens, whose commands ask for the host.
pub(crate) fn manage<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
) -> Result<(), &'static str> {
    let scope = match choice {
        ProfileChoice::Default => NativeProfileScope::default_profile(),
        ProfileChoice::Named(name) => {
            NativeProfileScope::named_profile(name.as_str()).map_err(|_| UNAVAILABLE)?
        }
    };
    let own = app.clone();
    let parts = Parts {
        store: Box::new(move || DeviceStore::open(&scope)),
        launch: Box::new(move || sidecar::desktop::launch(&own)),
        refusal: Box::new(|| None),
        policy: Policy::default(),
        ask_again: ASK_AGAIN,
    };
    // Without a master key no hub starts, and so none is there to pair with.
    let material = || Err(StartMaterialUnavailable);
    let on_ready = Box::new(|_, _| -> super::Preparation { Box::pin(async { Ok(()) }) });
    let host = HubHost::new(parts, Box::new(material), on_ready).map_err(|_| UNAVAILABLE)?;
    app.manage(Arc::new(host));
    Ok(())
}

pub(crate) fn host<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<HubHost>> {
    app.try_state::<Arc<HubHost>>()
        .map(|host| host.inner().clone())
}

/// Starts the tray and all that goes on without a window around the host.
pub(crate) fn begin<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
    site: Arc<Site>,
) -> Result<(), Box<dyn Error>> {
    let host = host(app).ok_or(UNAVAILABLE)?;
    let events: Arc<dyn HubEvents> = tray::native::start(app, choice, host.clone(), site)?;
    host.attach(&events);
    Ok(())
}
