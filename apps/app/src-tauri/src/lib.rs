#![forbid(unsafe_code)]

pub mod approval;
pub mod autostart;
#[cfg(any(feature = "desktop", test))]
pub mod device_store;
#[cfg(any(feature = "desktop", test))]
pub mod forget;
pub mod hub_child;
#[cfg(any(feature = "desktop", test))]
pub mod instance;
#[cfg(any(feature = "desktop", test))]
pub mod native_profile;
pub mod power;
#[cfg(any(feature = "desktop", test))]
pub mod profile;
pub mod quit;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod shell;
pub mod shutdown;
pub mod sidecar;
#[cfg(any(feature = "desktop", all(test, feature = "desktop-tests")))]
mod startup;
#[cfg(any(feature = "desktop", test))]
pub mod transport_adapter;
pub mod tray;
#[cfg(any(feature = "desktop", test))]
pub mod trust;
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod window_security;

#[cfg(feature = "desktop")]
pub fn run() -> Result<(), &'static str> {
    use autostart::launch::{How, SHUTDOWN_FORWARD_UNAVAILABLE, split};

    const REFUSED: &str = "DESKTOP_ARGUMENTS_REFUSED";
    let (how, arguments) = split(std::env::args_os().skip(1)).map_err(|_| REFUSED)?;
    let launch = instance::Launch::from_arguments(arguments).map_err(|_| REFUSED)?;
    if how == How::ShutdownHub {
        return Err(SHUTDOWN_FORWARD_UNAVAILABLE);
    }
    let choice = launch.profile;
    let mut context = tauri::generate_context!();
    profile::context::configure_context(&mut context, &choice)
        .map_err(|_| "DESKTOP_PROFILE_UNAVAILABLE")?;
    let isolation = window_security::prepare_context(&mut context)?;
    let site = std::sync::Arc::new(quit::site::Site::default());
    let builder = quit::native::serve(tauri::Builder::default(), &isolation, site.clone());
    let builder = shell::configure(builder, isolation).manage(sidecar::desktop::Hub::default());
    let app = startup::start(builder, context, &choice, how, |app| {
        native_profile::desktop::hold(app, choice.clone(), launch.request)
    })?;
    if let Some(app) = app {
        let hub = std::sync::Arc::new(tray::hub::NoHub);
        app.run(move |app, event| {
            startup::when_ready(app, &event, || {
                tray::native::start(app, &choice, hub.clone(), site.clone())
            });
            shutdown::native::on_event(app, &event);
            instance::desktop::on_event(app, &event);
            sidecar::desktop::on_event(app, &event);
            native_profile::desktop::on_event(app, &event);
        });
    }
    Ok(())
}
