use super::{ProfileChoice, ProfileName};
use std::ffi::{OsStr, OsString};
use std::fmt;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ProfileSelectionError;

impl fmt::Display for ProfileSelectionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Native profile arguments unavailable")
    }
}

impl std::error::Error for ProfileSelectionError {}

/// Reads the arguments after the program's name: none, or exactly `--profile <name>`.
pub(crate) fn select_native_profile(
    arguments: impl IntoIterator<Item = OsString>,
) -> Result<ProfileChoice, ProfileSelectionError> {
    let mut arguments = arguments.into_iter();
    let Some(flag) = arguments.next() else {
        return Ok(ProfileChoice::Default);
    };
    if flag.as_os_str() != OsStr::new("--profile") {
        return Err(ProfileSelectionError);
    }
    let name = arguments.next().ok_or(ProfileSelectionError)?;
    if arguments.next().is_some() {
        return Err(ProfileSelectionError);
    }
    let name = name.as_os_str().to_str().ok_or(ProfileSelectionError)?;
    ProfileName::new(name)
        .map(ProfileChoice::Named)
        .map_err(|_| ProfileSelectionError)
}

#[cfg(test)]
#[path = "selection/tests.rs"]
mod tests;
