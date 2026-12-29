//! `--shutdown-hub`: ends the running apps of this user with their hubs, for an installer that is
//! about to replace DraftYak's files. It opens no window, starts no hub and creates no profile.

use std::collections::BTreeSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::thread;
use std::time::Duration;

use draftyak_native_profile_resource::profile_base;

use crate::native_profile::{ProfileRefusal, close};
use crate::profile::{NativeProfileLocation, ProfileChoice};

/// The installer gives up after 30 seconds. A last question to an app that no longer answers can
/// take four seconds more than this.
pub(crate) const WITHIN: Duration = Duration::from_secs(25);

/// Without an error none of the chosen profiles is in use any more.
pub fn run(choice: &ProfileChoice) -> Result<(), &'static str> {
    profile_base()
        .ok_or(ProfileRefusal::Unavailable)
        .and_then(|base| shut_down(&base, choice, WITHIN))
        .map_err(ProfileRefusal::code)
}

/// Ends the app of a named profile. An installer names none, so the default choice stands for every
/// profile in `base`. All of them are asked at once and share the time.
pub fn shut_down(
    base: &Path,
    choice: &ProfileChoice,
    within: Duration,
) -> Result<(), ProfileRefusal> {
    let profiles = match choice {
        ProfileChoice::Named(_) => BTreeSet::from([choice.clone()]),
        ProfileChoice::Default => profiles_in(base).map_err(|_| ProfileRefusal::Unavailable)?,
    };
    thread::scope(|scope| {
        let closing: Vec<_> = profiles
            .into_iter()
            .map(|profile| {
                thread::Builder::new()
                    .name("shutdown-hub".into())
                    .spawn_scoped(scope, move || shut_down_one(base, profile, within))
            })
            .collect();
        closing
            .into_iter()
            .map(|closed| closed.ok().and_then(|closed| closed.join().ok()))
            .map(|closed| closed.unwrap_or(Err(ProfileRefusal::Unavailable)))
            .fold(Ok(()), Result::and)
    })
}

fn shut_down_one(
    base: &Path,
    profile: ProfileChoice,
    within: Duration,
) -> Result<(), ProfileRefusal> {
    let location = NativeProfileLocation::in_base(profile, base.to_owned())
        .map_err(|_| ProfileRefusal::Unavailable)?;
    let directory = location.data_directory();
    close(directory, location.application_identifier(), within)
}

fn profiles_in(base: &Path) -> io::Result<BTreeSet<ProfileChoice>> {
    let entries = match fs::read_dir(base) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(BTreeSet::new()),
        entries => entries?,
    };
    let mut profiles = BTreeSet::new();
    for entry in entries {
        profiles.extend(entry?.file_name().to_str().and_then(profile_of));
    }
    Ok(profiles)
}

/// Windows and macOS find a folder by its name in any case, so an app may be using one that is
/// called `DraftYak`.
fn profile_of(folder: &str) -> Option<ProfileChoice> {
    if cfg!(any(windows, target_os = "macos")) {
        ProfileChoice::of_folder(&folder.to_ascii_lowercase())
    } else {
        ProfileChoice::of_folder(folder)
    }
}
