//! Holds the profile's data folder for this process, or hands the request to the app that has it.

use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use draftyak_native_profile_resource::{NativeProfileOwner, NativeProfileResourceError};

use crate::instance::LaunchRequest;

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
    Unavailable,
}

impl ProfileRefusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::Synced => "DESKTOP_PROFILE_SYNCED",
            Self::InUse => "DESKTOP_PROFILE_IN_USE",
            Self::RequestRefused => "DESKTOP_REQUEST_REFUSED",
            Self::Unavailable => "DESKTOP_PROFILE_UNAVAILABLE",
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
mod tests;
