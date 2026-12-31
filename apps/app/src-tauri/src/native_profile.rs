//! Holds the profile's data folder for this process, or hands the request to the app that has it.

use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use draftyak_native_profile_resource::{
    NativeProfileOwner, NativeProfileResourceError, hub_is_gone,
};

use crate::instance::LaunchRequest;
use crate::restore::UNFINISHED;
use crate::shutdown::HUB_STOP_UNCONFIRMED;

#[cfg(feature = "desktop")]
#[path = "native_profile/desktop.rs"]
pub(crate) mod desktop;

const RETRY: Duration = Duration::from_millis(200);

#[derive(Debug)]
pub enum ProfileClaim {
    Held(Box<NativeProfileOwner>),
    /// The app that already holds the profile took the request, so this one has nothing to do.
    Forwarded,
}

/// Fixed codes: none of them carries a path or a message of the operating system.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProfileRefusal {
    /// The folder is in a place that a sync service copies.
    Synced,
    /// Another app holds the profile and didn't answer.
    InUse,
    /// The running app refused the request.
    RequestRefused,
    /// No app holds the profile, but a hub still uses its data.
    HubRuns,
    Unavailable,
}

impl ProfileRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Synced => "DESKTOP_PROFILE_SYNCED",
            Self::InUse => "DESKTOP_PROFILE_IN_USE",
            Self::RequestRefused => "DESKTOP_REQUEST_REFUSED",
            Self::HubRuns => HUB_STOP_UNCONFIRMED,
            Self::Unavailable => "DESKTOP_PROFILE_UNAVAILABLE",
        }
    }
}

/// Asks the app that holds the profile to end, and returns once the profile is free and no hub uses
/// its data. Both are also so where no app runs. A folder that never was a profile isn't touched.
pub fn close(
    data_directory: &Path,
    application_identifier: &str,
    within: Duration,
) -> Result<(), ProfileRefusal> {
    if matches!(NativeProfileOwner::was_held(data_directory), Ok(false)) {
        return Ok(());
    }
    let deadline = Instant::now() + within;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let request = LaunchRequest::Close;
        match claim(data_directory, application_identifier, &request, left) {
            Ok(ProfileClaim::Held(mut owner)) => {
                let gone = wait_for_hub(data_directory, deadline);
                return owner
                    .dispose()
                    .map_err(|_| ProfileRefusal::Unavailable)
                    .and(gone);
            }
            // It is ending now.
            Ok(ProfileClaim::Forwarded) if Instant::now() < deadline => thread::sleep(RETRY),
            Ok(ProfileClaim::Forwarded) => return Err(ProfileRefusal::InUse),
            Err(refusal) => return Err(refusal),
        }
    }
}

/// A hub that didn't stop in time goes a moment after its app. One that was being made from a backup
/// works in a folder of its own.
fn wait_for_hub(data_directory: &Path, deadline: Instant) -> Result<(), ProfileRefusal> {
    let unfinished = data_directory.join(UNFINISHED);
    loop {
        let gone =
            hub_is_gone(data_directory).and_then(|gone| Ok(gone && hub_is_gone(&unfinished)?));
        match gone {
            Ok(true) => return Ok(()),
            _ if Instant::now() < deadline => thread::sleep(RETRY),
            Ok(false) => return Err(ProfileRefusal::HubRuns),
            Err(_) => return Err(ProfileRefusal::Unavailable),
        }
    }
}

/// An app that is quitting holds its profile a little longer but no longer answers, so this tries
/// again until the time limit.
pub fn claim(
    data_directory: &Path,
    application_identifier: &str,
    request: &LaunchRequest,
    within: Duration,
) -> Result<ProfileClaim, ProfileRefusal> {
    let deadline = Instant::now() + within;
    loop {
        let mut failure = match NativeProfileOwner::acquire(data_directory, application_identifier)
        {
            Ok(owner) => return Ok(ProfileClaim::Held(Box::new(owner))),
            Err(failure) => failure,
        };
        let error = failure.error();
        let running = failure.running_instance();
        if failure.dispose().is_err() {
            return Err(ProfileRefusal::Unavailable);
        }
        match running.map(|running| running.send(&request.encode())) {
            Some(Ok(true)) => return Ok(ProfileClaim::Forwarded),
            Some(Ok(false)) => return Err(ProfileRefusal::RequestRefused),
            Some(Err(_)) if Instant::now() < deadline => thread::sleep(RETRY),
            Some(Err(_)) => return Err(ProfileRefusal::InUse),
            None if error == NativeProfileResourceError::SyncedPath => {
                return Err(ProfileRefusal::Synced);
            }
            None => return Err(ProfileRefusal::Unavailable),
        }
    }
}

#[cfg(test)]
#[path = "native_profile/tests.rs"]
pub(crate) mod tests;
