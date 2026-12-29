use std::path::PathBuf;

use tauri::Manager;
use tauri::utils::config::{AppDirectoriesOverride, Config};

use super::{DEFAULT_IDENTIFIER, NativeProfileError, NativeProfileLocation, ProfileChoice};

/// Gives the profile its own identifier and folders before anything of the app is built.
pub(crate) fn configure_context<R: tauri::Runtime>(
    context: &mut tauri::Context<R>,
    choice: &ProfileChoice,
) -> Result<(), NativeProfileError> {
    configure_config(context.config_mut(), choice)
}

fn configure_config(config: &mut Config, choice: &ProfileChoice) -> Result<(), NativeProfileError> {
    if config.identifier != DEFAULT_IDENTIFIER || config.app.app_directories_override.is_some() {
        return Err(NativeProfileError::ContextMismatch);
    }
    let native_base = if cfg!(target_os = "windows") {
        "$LOCALDATA"
    } else if cfg!(any(target_os = "macos", target_os = "linux")) {
        "$DATA"
    } else {
        return Err(NativeProfileError::InvalidLocation);
    };
    // Tauri resolves the token itself. A checked name can't add a path or another token.
    let root = PathBuf::from(native_base).join(choice.directory_component());
    let identifier = choice.application_identifier();
    config.identifier = identifier;
    config.app.app_directories_override = Some(AppDirectoriesOverride::Root(root));
    Ok(())
}

/// Checks the folders that the running app resolved before it opens a window.
pub(crate) fn validate_app<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    choice: &ProfileChoice,
) -> Result<(), NativeProfileError> {
    let location = NativeProfileLocation::from_app(app, choice.clone())?;
    let resolver = app.path();
    let paths = [
        resolver
            .app_config_dir()
            .map_err(|_| NativeProfileError::InvalidLocation)?,
        resolver
            .app_data_dir()
            .map_err(|_| NativeProfileError::InvalidLocation)?,
        resolver
            .app_local_data_dir()
            .map_err(|_| NativeProfileError::InvalidLocation)?,
        resolver
            .app_cache_dir()
            .map_err(|_| NativeProfileError::InvalidLocation)?,
        resolver
            .app_log_dir()
            .map_err(|_| NativeProfileError::InvalidLocation)?,
    ];
    validate_resolved_paths(&location, paths)
}

fn validate_resolved_paths(
    location: &NativeProfileLocation,
    paths: [PathBuf; 5],
) -> Result<(), NativeProfileError> {
    let root = location.data_directory();
    let expected = [
        root.to_path_buf(),
        root.to_path_buf(),
        root.to_path_buf(),
        root.join("caches"),
        root.join("logs"),
    ];
    if paths != expected {
        return Err(NativeProfileError::ContextMismatch);
    }
    Ok(())
}

#[cfg(test)]
#[path = "context/tests.rs"]
mod tests;
