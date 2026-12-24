#![forbid(unsafe_code)]

pub mod approval;
#[cfg(any(feature = "desktop", test))]
pub mod device_store;
#[cfg(any(feature = "desktop", test))]
pub mod forget;
pub mod hub_child;
#[cfg(any(feature = "desktop", test))]
pub mod instance;
#[cfg(any(feature = "desktop", test))]
pub mod native_profile;
#[cfg(any(feature = "desktop", test))]
pub mod profile;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod shell;
pub mod sidecar;
#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
mod startup;
#[cfg(any(feature = "desktop", test))]
pub mod transport_adapter;
#[cfg(any(feature = "desktop", test))]
pub mod trust;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod window_security;

pub mod autostart;
pub mod power;

#[cfg(feature = "desktop")]
pub fn run() -> Result<(), &'static str> {
    let launch = instance::Launch::from_arguments(std::env::args_os().skip(1))
        .map_err(|_| "DESKTOP_ARGUMENTS_REFUSED")?;
    let choice = launch.profile;
    let mut context = tauri::generate_context!();
    profile::context::configure_context(&mut context, &choice)
        .map_err(|_| "DESKTOP_PROFILE_UNAVAILABLE")?;
    let isolation = window_security::prepare_context(&mut context)?;
    let builder = shell::configure(tauri::Builder::default(), isolation)
        .manage(sidecar::desktop::Hub::default());
    let app = startup::start(builder, context, &choice, |app| {
        native_profile::desktop::hold(app, choice.clone(), launch.request)
    })?;
    if let Some(app) = app {
        app.run(|app, event| {
            instance::desktop::on_event(app, &event);
            sidecar::desktop::on_event(app, &event);
            native_profile::desktop::on_event(app, &event);
        });
    }
    Ok(())
}
