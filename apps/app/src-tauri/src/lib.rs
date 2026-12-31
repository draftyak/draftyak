#![forbid(unsafe_code)]

#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod admin;
pub mod approval;
pub mod autostart;
pub mod backup;
#[cfg(any(feature = "desktop", test))]
pub mod bootstrap;
#[cfg(any(feature = "desktop", test))]
pub mod clipboard;
#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod device_store;
#[cfg(any(feature = "desktop", test))]
pub mod dialogs;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod events_adapter;
#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod external;
#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod forget;
#[cfg(any(feature = "desktop", test))]
pub mod forget_window;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod hub_api;
pub mod hub_child;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod hub_host;
#[cfg(any(feature = "desktop", test))]
pub mod instance;
pub mod link_registration;
#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod master_key;
#[cfg(any(feature = "desktop", test))]
pub mod native_profile;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod onboarding;
#[cfg(all(test, not(target_os = "macos"), feature = "native-engine-tests"))]
mod own_process;
#[cfg(any(feature = "desktop", test))]
pub mod pairing;
#[cfg(any(feature = "desktop", test))]
pub mod pairing_hub;
pub mod power;
#[cfg(any(feature = "desktop", test))]
pub mod profile;
pub mod quit;
pub mod restore;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod shell;
pub mod shutdown;
#[cfg(any(feature = "desktop", test))]
pub mod shutdown_hub;
pub mod sidecar;
#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
mod startup;
#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod transport_adapter;
pub mod tray;
#[cfg(any(feature = "desktop", feature = "desktop-tests", test))]
pub mod trust;
pub mod upgrade;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod window_security;

#[cfg(feature = "desktop")]
pub fn run() -> Result<(), &'static str> {
    const REFUSED: &str = "DESKTOP_ARGUMENTS_REFUSED";
    let arguments = std::env::args_os().skip(1);
    let (how, arguments) = autostart::launch::split(arguments).map_err(|_| REFUSED)?;
    let launch = instance::Launch::from_arguments(how, arguments).map_err(|_| REFUSED)?;
    if matches!(launch.request, instance::LaunchRequest::Close) {
        return shutdown_hub::run(&launch.profile);
    }
    let quiet = launch.is_quiet();
    let choice = launch.profile;
    let mut context = tauri::generate_context!();
    profile::context::configure_context(&mut context, &choice)
        .map_err(|_| "DESKTOP_PROFILE_UNAVAILABLE")?;
    let isolation = window_security::prepare_context(&mut context)?;
    let site = std::sync::Arc::new(quit::site::Site::default());
    let builder = quit::native::serve(tauri::Builder::default(), &isolation, site.clone());
    let builder = shell::configure(builder, isolation);
    let app = startup::start(builder, context, &choice, quiet, |app| {
        upgrade::desktop::note(app.handle());
        let held = native_profile::desktop::hold(app, choice.clone(), launch.request)?;
        if held {
            hub_host::desktop::manage(app.handle(), &choice)?;
        }
        Ok(held)
    })?;
    if let Some(app) = app {
        let mut restart = startup::Restart::default();
        app.run(move |app, event| {
            startup::when_ready(app, &event, || {
                hub_host::desktop::begin(app, &choice, site.clone())?;
                native_profile::desktop::listen(app);
                upgrade::desktop::watch(app);
                Ok(())
            });
            backup::native::on_event(app, &event);
            shutdown::native::on_event(app, &event);
            instance::desktop::on_event(app, &event);
            native_profile::desktop::on_event(app, &event);
            restart.on_event(app, &event, |env| {
                let resident = tray::native::resident(app);
                if !resident.is_some_and(|resident| resident.quit.stays_closed()) {
                    tauri::process::restart(env);
                }
            });
        });
    }
    Ok(())
}
