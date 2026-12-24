#![forbid(unsafe_code)]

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
#[cfg(any(feature = "desktop", feature = "desktop-tests"))]
pub mod window_security;

#[cfg(feature = "desktop")]
pub fn run() -> Result<(), &'static str> {
    let choice = profile::selection::select_native_profile(std::env::args_os().skip(1))
        .map_err(|_| "DESKTOP_PROFILE_UNAVAILABLE")?;
    let mut context = tauri::generate_context!();
    profile::context::configure_context(&mut context, &choice)
        .map_err(|_| "DESKTOP_PROFILE_UNAVAILABLE")?;
    let isolation = window_security::prepare_context(&mut context)?;
    let builder = shell::configure(tauri::Builder::default(), isolation);
    startup::start(builder, context, &choice)?.run(|_, _| {});
    Ok(())
}
