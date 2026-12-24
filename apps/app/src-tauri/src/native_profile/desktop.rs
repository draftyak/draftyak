//! Keeps the selected profile's folder for as long as the app runs.

use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use draftyak_native_profile_resource::NativeProfileOwner;
use tauri::{App, AppHandle, Manager, RunEvent, Runtime};

use super::{ProfileClaim, ProfileRefusal, claim};
use crate::instance::{self, LaunchRequest};
use crate::profile::{NativeProfileLocation, ProfileChoice};

// Longer than the running app needs to quit.
const CLAIM_WITHIN: Duration = Duration::from_secs(20);

struct HeldProfile {
    data_directory: PathBuf,
    owner: Mutex<Option<NativeProfileOwner>>,
}

/// Returns whether this process now holds the profile. If not, the running app took the request.
pub(crate) fn hold<R: Runtime>(
    app: &App<R>,
    choice: ProfileChoice,
    request: LaunchRequest,
) -> Result<bool, &'static str> {
    let location = NativeProfileLocation::from_app(app.handle(), choice)
        .map_err(|_| ProfileRefusal::Unavailable.code())?;
    let claimed = claim(
        location.data_directory(),
        location.application_identifier(),
        &request,
        CLAIM_WITHIN,
    );
    match claimed.map_err(ProfileRefusal::code)? {
        ProfileClaim::Forwarded => Ok(false),
        ProfileClaim::Held(owner) => {
            instance::desktop::listen(app.handle(), &owner, request);
            app.manage(HeldProfile {
                data_directory: location.data_directory().to_owned(),
                owner: Mutex::new(Some(*owner)),
            });
            Ok(true)
        }
    }
}

/// The data folder of the held profile. `None` once the folder, its permissions or its lock are no
/// longer the ones that this app took.
pub(crate) fn data_directory<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    let held = app.try_state::<HeldProfile>()?;
    let mut owner = held.owner.lock().unwrap_or_else(PoisonError::into_inner);
    owner.as_mut()?.revalidate().ok()?;
    Some(held.data_directory.clone())
}

pub(crate) fn on_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    if !matches!(event, RunEvent::Exit) {
        return;
    }
    if let Some(held) = app.try_state::<HeldProfile>() {
        let mut owner = held.owner.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(mut owner) = owner.take() {
            let _ = owner.dispose();
        }
    }
}
