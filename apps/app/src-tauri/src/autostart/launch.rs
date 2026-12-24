//! The arguments DraftYak starts itself with. What is left after them is the profile's, which the
//! profile's own check accepts or refuses.

use std::ffi::OsString;

pub const PROFILE: &str = "--profile";
/// Start with only the tray.
pub const MINIMIZED: &str = "--minimized";
/// Ask the running app of this profile to close, and wait until it has.
pub const SHUTDOWN_HUB: &str = "--shutdown-hub";
/// This build can't reach the running app of a profile, so it says so instead of claiming it closed.
pub const SHUTDOWN_FORWARD_UNAVAILABLE: &str = "SHUTDOWN_FORWARD_UNAVAILABLE";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum How {
    Normally,
    Minimized,
    ShutdownHub,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LaunchError;

/// Splits the arguments after the program's name. Each flag may stand once, and only one of them.
pub fn split(
    arguments: impl IntoIterator<Item = OsString>,
) -> Result<(How, Vec<OsString>), LaunchError> {
    let mut how = How::Normally;
    let mut rest = Vec::new();
    for argument in arguments {
        let flag = if argument == MINIMIZED {
            How::Minimized
        } else if argument == SHUTDOWN_HUB {
            How::ShutdownHub
        } else {
            rest.push(argument);
            continue;
        };
        if how != How::Normally {
            return Err(LaunchError);
        }
        how = flag;
    }
    Ok((how, rest))
}
