//! The owner of one profile directory, and the refusals that can still hold native handles.

use crate::instance_channel::InstanceAddress;
use crate::profile_directory::matches_profile_directory;
use crate::profile_synced_policy::{
    PolicyPlatform, ProfileSyncedPolicyInput, ProfileSyncedPolicyRefusal,
    check_profile_synced_policy,
};
use std::error::Error;
use std::fmt;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;

#[cfg(any(target_os = "linux", target_os = "macos"))]
use super::unix::{
    LOCK_NAME, UnixAcquireFailure as PlatformAcquireFailure,
    UnixProfileResource as PlatformResource,
};
#[cfg(windows)]
use super::windows::{
    LOCK_NAME, WindowsAcquireFailure as PlatformAcquireFailure,
    WindowsProfileResource as PlatformResource,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NativeProfileResourceError {
    InvalidPath,
    SyncedPath,
    PermissionDenied,
    AclUnavailable,
    UntrustedAncestor,
    Changed,
    InUse,
    Io,
    Retired,
    UnlockFailed,
    CloseUncertain,
}

impl fmt::Display for NativeProfileResourceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Native profile resource unavailable")
    }
}

impl Error for NativeProfileResourceError {}

/// A failed home lookup can still own handles, so it travels as a value and not as a code.
pub(super) enum PolicyCheckFailure {
    Policy(NativeProfileResourceError),
    Home(super::canonical_home::CanonicalHomeFailure),
}

impl From<NativeProfileResourceError> for PolicyCheckFailure {
    fn from(error: NativeProfileResourceError) -> Self {
        Self::Policy(error)
    }
}

/// The profile directory and its lock, held until `dispose`.
#[must_use = "keep the profile owner and dispose it explicitly"]
pub struct NativeProfileOwner {
    resource: PlatformResource,
}

impl fmt::Debug for NativeProfileOwner {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("NativeProfileOwner(..)")
    }
}

impl NativeProfileOwner {
    /// Takes the directory that the app resolved for its profile, and creates it if it's missing.
    /// The identifier must name the same profile.
    pub fn acquire(
        data_directory: &Path,
        application_identifier: &str,
    ) -> Result<Self, NativeProfileAcquireFailure> {
        if !matches_profile_directory(data_directory, application_identifier) {
            return Err(NativeProfileAcquireFailure { retained: None });
        }
        match PlatformResource::acquire(data_directory) {
            Ok(resource) => Ok(Self { resource }),
            Err(retained) => Err(NativeProfileAcquireFailure {
                retained: Some(retained),
            }),
        }
    }

    /// Whether an app has held this directory as its profile at any time. It takes, checks and
    /// creates nothing.
    pub fn was_held(data_directory: &Path) -> io::Result<bool> {
        match fs::symlink_metadata(data_directory.join(LOCK_NAME)) {
            Ok(_) => Ok(true),
            Err(error)
                if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) =>
            {
                Ok(false)
            }
            Err(error) => Err(error),
        }
    }

    /// Checks that user, directories, permissions and lock are still the ones that were taken.
    pub fn revalidate(&mut self) -> Result<(), NativeProfileResourceError> {
        self.resource.revalidate()
    }

    /// Where this app listens for further starts of the same profile.
    pub fn instance_address(&self) -> Option<InstanceAddress> {
        self.resource.instance_address().map(InstanceAddress::new)
    }

    /// Ends use for good. The lock stays held until `dispose`.
    pub fn retire(&mut self) {
        self.resource.retire();
    }

    /// A failed unlock can be tried again. A handle whose close failed is never closed twice,
    /// because its number may already belong to something else.
    pub fn dispose(&mut self) -> Result<(), NativeProfileResourceError> {
        self.resource.dispose()
    }
}

/// A refusal that may still hold native handles.
#[must_use = "keep the refusal until its disposal is confirmed"]
pub struct NativeProfileAcquireFailure {
    retained: Option<PlatformAcquireFailure>,
}

impl NativeProfileAcquireFailure {
    pub fn error(&self) -> NativeProfileResourceError {
        self.retained.as_ref().map_or(
            NativeProfileResourceError::InvalidPath,
            PlatformAcquireFailure::error,
        )
    }

    /// Where the app that holds this profile listens. `None` for every other failure.
    pub fn running_instance(&self) -> Option<InstanceAddress> {
        if self.error() != NativeProfileResourceError::InUse {
            return None;
        }
        self.retained
            .as_ref()?
            .instance_address()
            .map(InstanceAddress::new)
    }

    pub fn dispose(&mut self) -> Result<(), NativeProfileResourceError> {
        self.retained
            .as_mut()
            .map_or(Ok(()), PlatformAcquireFailure::dispose)
    }
}

impl fmt::Debug for NativeProfileAcquireFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeProfileAcquireFailure")
            .field("error", &self.error())
            .finish()
    }
}

impl fmt::Display for NativeProfileAcquireFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.error(), formatter)
    }
}

impl Error for NativeProfileAcquireFailure {}

pub(super) fn check_policy_paths(
    spelling: &Path,
    canonical: &Path,
    #[cfg(any(target_os = "linux", target_os = "macos"))] captured_uid: u32,
    #[cfg(windows)] captured_sid: &[u8],
) -> Result<(), PolicyCheckFailure> {
    let spelling = spelling
        .to_str()
        .ok_or(NativeProfileResourceError::InvalidPath)?;
    let canonical = canonical
        .to_str()
        .ok_or(NativeProfileResourceError::InvalidPath)?;
    let platform = if cfg!(windows) {
        PolicyPlatform::Windows
    } else {
        PolicyPlatform::Posix
    };
    match check_profile_synced_policy(ProfileSyncedPolicyInput {
        platform,
        spelling,
        canonical,
        canonical_home: None,
    }) {
        Ok(()) => return Ok(()),
        Err(ProfileSyncedPolicyRefusal::InvalidPath) => {
            return Err(NativeProfileResourceError::InvalidPath.into());
        }
        Err(ProfileSyncedPolicyRefusal::SyncedPath) => {}
    }
    // A home folder that happens to carry a synced folder's name is the only exception.
    let home = super::canonical_home::current_canonical_home().map_err(PolicyCheckFailure::Home)?;
    let canonical_home = match home.as_ref() {
        Some(home) => {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            let bound_home = home.for_unix_user(captured_uid);
            #[cfg(windows)]
            let bound_home = home.for_windows_user(captured_sid);
            let bound_home = bound_home.ok_or(NativeProfileResourceError::Changed)?;
            policy_home_spelling(bound_home)
        }
        None => None,
    };
    check_profile_synced_policy(ProfileSyncedPolicyInput {
        platform,
        spelling,
        canonical,
        canonical_home,
    })
    .map_err(|refusal| {
        PolicyCheckFailure::Policy(match refusal {
            ProfileSyncedPolicyRefusal::InvalidPath => NativeProfileResourceError::InvalidPath,
            ProfileSyncedPolicyRefusal::SyncedPath => NativeProfileResourceError::SyncedPath,
        })
    })
}

#[cfg(windows)]
pub(super) fn policy_home_spelling(value: &str) -> Option<&str> {
    if value.contains('\0')
        || value.encode_utf16().take(super::MAX_PATH_UNITS + 1).count() > super::MAX_PATH_UNITS
    {
        return None;
    }
    let candidate = match value.strip_prefix(r"\\?\") {
        Some(disk)
            if disk
                .as_bytes()
                .first()
                .is_some_and(|byte| byte.is_ascii_alphabetic())
                && disk.as_bytes().get(1) == Some(&b':')
                && disk.as_bytes().get(2) == Some(&b'\\') =>
        {
            disk
        }
        Some(_) => return None,
        None => value,
    };
    let path = Path::new(candidate);
    let mut components = path.components();
    if !matches!(components.next(), Some(std::path::Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::Disk(_)))
        || !matches!(components.next(), Some(std::path::Component::RootDir))
    {
        return None;
    }
    (super::is_supported_location(path) && path.to_str() == Some(candidate)).then_some(candidate)
}

#[cfg(not(windows))]
fn policy_home_spelling(value: &str) -> Option<&str> {
    Some(value)
}

#[cfg(all(test, windows))]
#[path = "policy_home_tests.rs"]
mod policy_home_tests;
