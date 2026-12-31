//! The host in the running app: made once for the profile this app holds, and wired to its tray, its
//! page and its approval window.

use std::error::Error;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use draftyak_transport::{
    key_store::{NativeHubMasterKeyStore, StoreError},
    sidecar::{SidecarError, random_bootstrap_secret},
};
use tauri::{AppHandle, Manager, Runtime, async_runtime};

use super::{Device, HUB_ALREADY_STARTED, HubHost, HubPhase, Parts};
use crate::admin;
use crate::approval::{
    panel::Panel,
    send::hub::{SendHub, SendSource},
};
use crate::backup;
use crate::bootstrap;
use crate::clipboard;
use crate::device_store::DeviceStore;
use crate::forget_window::{self, OwnHub};
use crate::hub_api::HubApi;
use crate::link_registration;
use crate::native_profile::desktop::data_directory;
use crate::onboarding::{
    self, FirstRun,
    choice::Choice,
    recovery::{RecoveryKeeper, for_every_start},
    steps::HubStage,
};
use crate::pairing::{self, intake::Place};
use crate::profile::ProfileChoice;
use crate::quit::site::Site;
use crate::restore::{self, Restores};
use crate::shell::{self, Mode};
use crate::sidecar::{self, Policy};
use crate::transport_adapter::HubClient;
use crate::tray;
use crate::tray::hub::HubEvents;
use crate::trust::{HubStanding, HubTrust};
use crate::upgrade::{Upgrade, desktop::noted};

const UNAVAILABLE: &str = "HUB_HOST_UNAVAILABLE";
const ASK_AGAIN: Duration = Duration::from_secs(30);

/// Before the main window opens, whose commands ask for the host.
pub(crate) fn manage<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
) -> Result<(), &'static str> {
    let scope = choice.store_scope().map_err(StoreError::code)?;
    let keeper = onboarding::native::keeper(app, scope.clone());
    let upgrade = noted(app).ok_or(UNAVAILABLE)?;
    let restores = Arc::new(Restores::new(restore_parts(app, choice, upgrade.clone())?));
    let recovery = for_every_start(keeper.clone(), restores.clone());
    let (material, on_ready) = bootstrap::for_app(app, choice, recovery)?;
    let settled = restores.clone();
    let material = material.settling(move || settled.settle());
    let refusal = material.last_refusal();
    let material = upgrade.guard(material);
    let (own, holder) = (app.clone(), app.clone());
    let parts = Parts {
        store: Box::new(move || {
            device_store(data_directory(&holder), || DeviceStore::open(&scope))
        }),
        launch: Box::new(move || sidecar::desktop::launch(&own)),
        refusal: Box::new(move || upgrade.refusal().or_else(|| refusal.code())),
        policy: Policy::default(),
        ask_again: ASK_AGAIN,
    };
    let host = HubHost::new(parts, Box::new(material), on_ready).map_err(|_| UNAVAILABLE)?;
    app.manage(keeper);
    app.manage(restores);
    app.manage(Arc::new(host));
    Ok(())
}

fn restore_parts<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
    upgrade: Arc<Upgrade>,
) -> Result<restore::Parts, &'static str> {
    let scope = choice.store_scope().map_err(StoreError::code)?;
    let (devices, holder, own) = (scope.clone(), app.clone(), app.clone());
    Ok(restore::Parts {
        folder: Box::new(move || data_directory(&holder)),
        keys: Box::new(move || {
            let store = NativeHubMasterKeyStore::open_profile(&scope).map_err(StoreError::code)?;
            Ok(Box::new(store))
        }),
        unpair: Box::new(move || {
            DeviceStore::open(&devices)
                .and_then(|store| store.forget_own_hub())
                .map_err(StoreError::code)
        }),
        launch: Box::new(move |data| {
            upgrade.check()?;
            sidecar::desktop::launch_in(&own, data)
        }),
        secret: Box::new(|| random_bootstrap_secret().map_err(SidecarError::code)),
        policy: Policy::default(),
    })
}

/// The profile's device keys, with its folder as the place that says when forgetting the hub isn't
/// finished. They stay closed once the folder isn't this app's any more.
fn device_store(
    folder: Option<PathBuf>,
    open: impl FnOnce() -> Result<DeviceStore, StoreError>,
) -> Result<DeviceStore, StoreError> {
    let folder = folder.ok_or(StoreError::Unavailable)?;
    Ok(open()?.marking_in(&folder))
}

pub(crate) fn host<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<HubHost>> {
    app.try_state::<Arc<HubHost>>()
        .map(|host| host.inner().clone())
}

/// Starts the tray and all that goes on without a window around the host, and then what the owner
/// chose earlier.
pub(crate) fn begin<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
    site: Arc<Site>,
) -> Result<(), Box<dyn Error>> {
    let host = host(app).ok_or(UNAVAILABLE)?;
    app.manage(clipboard::native::of(app));
    let events: Arc<dyn HubEvents> = tray::native::start(app, choice, host.clone(), site)?;
    host.attach(&events);

    let own = host.clone();
    app.state::<HubApi>().serve(move || own.client());
    let own = host.clone();
    app.manage(SendSource::new(move || {
        own.client().map(|client| client as Arc<dyn SendHub>)
    }));
    let own = host.clone();
    admin::install(app, move || own.client(), shell::open_panel);
    backup::native::install(app);
    let around = Arc::new(Around {
        app: app.clone(),
        host: host.clone(),
    });
    app.manage(forget_window::native::door(app, around.clone()));

    let keeper = app.state::<Arc<RecoveryKeeper>>().inner().clone();
    let own = app.clone();
    let open = Box::new(move |panel: Box<dyn Panel>| shell::open_panel(&own, panel));
    let restores = app.state::<Arc<Restores>>().inner().clone();
    onboarding::native::start(app, host.clone(), host.watch(), keeper, restores, open)?;

    // After the first run, whose choice of a hub the pairing makes too.
    let own = app.clone();
    let show = Box::new(move |panel: Box<dyn Panel>, place: Place| match place {
        Place::Take => shell::open_panel(&own, panel),
        Place::IfFree => shell::open_panel_if_free(&own, panel),
    });
    let register = link_registration::native::register;
    pairing::native::start(app, choice, around, show, register);
    Ok(())
}

impl onboarding::steps::Host for HubHost {
    fn client(&self) -> Option<Arc<HubClient>> {
        self.client()
    }

    fn stage(&self) -> HubStage {
        let state = self.state();
        match (state.mode, &state.hub, &state.standing) {
            (Some(Mode::Hub), HubPhase::Ready, _) => HubStage::Ready,
            (Some(Mode::Hub), HubPhase::Failed(code), _) => HubStage::failed(code),
            (Some(Mode::Hub), ..) | (_, HubPhase::Starting, _) => HubStage::Starting,
            (Some(Mode::Connect), _, HubStanding::Unavailable(error))
                if self.device() == Device::Locked =>
            {
                HubStage::failed(error.code())
            }
            (Some(Mode::Connect) | None, ..) => HubStage::Elsewhere,
        }
    }

    fn start(&self, mode: Mode) -> Result<(), &'static str> {
        match self.start(mode) {
            Err(HUB_ALREADY_STARTED) => Ok(()),
            taken => taken,
        }
    }

    fn restart(&self) -> Result<(), &'static str> {
        self.restart()
    }

    fn is_free(&self) -> bool {
        self.is_free()
    }
}

struct Around<R: Runtime> {
    app: AppHandle<R>,
    host: Arc<HubHost>,
}

impl<R: Runtime> pairing::Surroundings for Around<R> {
    fn runs_a_hub(&self) -> bool {
        self.host.state().mode == Some(Mode::Hub)
    }

    fn trust(&self) -> Option<HubTrust> {
        self.host.client().map(|client| client.trust().clone())
    }

    /// The same choice as the page's, so that the next start of the app takes it up.
    fn open(&self) {
        if self.host.state().mode == Some(Mode::Connect) {
            // Keys that couldn't be opened are tried again.
            let _ = self.host.retry();
        } else if let Some(first_run) = self.app.try_state::<Arc<dyn FirstRun>>() {
            let chosen = first_run.inner().clone().select(Mode::Connect);
            async_runtime::spawn(async move {
                if let Err(code) = chosen.await {
                    tray::native::log(code);
                }
            });
        }
    }

    fn refusal(&self) -> Option<StoreError> {
        // In any other phase the keys are being opened again.
        let settled = self.host.state().hub == HubPhase::Off;
        self.host.refusal().filter(|_| settled)
    }

    fn changed(&self) {
        self.host.announce();
    }
}

impl<R: Runtime> forget_window::Host for Around<R> {
    fn client(&self) -> Option<Arc<HubClient>> {
        self.host.client()
    }

    fn refusal(&self) -> Option<StoreError> {
        self.host.refusal()
    }

    fn own_hub(&self) -> Option<OwnHub> {
        let state = self.host.state();
        (state.mode == Some(Mode::Hub)).then_some(match state.hub {
            HubPhase::Ready => OwnHub::Ready,
            HubPhase::Failed(code) => OwnHub::Failed(code),
            _ => OwnHub::Starting,
        })
    }

    fn retry(&self) -> Result<(), &'static str> {
        self.host.retry()
    }

    fn forget_choice(&self) -> Result<(), &'static str> {
        let folder = data_directory(&self.app).ok_or("DESKTOP_PROFILE_UNAVAILABLE")?;
        Choice::in_folder(&folder)
            .forget()
            .map_err(|refusal| refusal.code())
    }

    fn leave(&self) -> Result<(), &'static str> {
        self.host.leave()
    }
}

#[cfg(all(test, feature = "desktop-tests"))]
mod tests;
