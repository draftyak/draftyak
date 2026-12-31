//! The pairing of the profile that this app holds: its file, this computer's name and the links
//! that come in.

use std::{sync::Arc, time::Duration};

use tauri::{AppHandle, Manager, Runtime, async_runtime};

use super::{
    Connector, Now, Problem, Setup, Stage, Surroundings, device_name,
    intake::{Intake, Show},
};
use crate::{
    clipboard::Clipboard, instance::PendingLink, native_profile::desktop::data_directory,
    profile::ProfileChoice, shell::PairingDoor, tray::native::log,
};

const PACE: Duration = Duration::from_secs(2);
/// Leaves room for the longest name of a profile in brackets.
const LONGEST_COMPUTER_NAME: usize = 28;

/// Makes pairing available to the main window and to links. Runs once, when the event loop is
/// ready, and does its work beside the caller. `register` asks the system to hand links to this app.
pub fn start<R: Runtime>(
    app: &AppHandle<R>,
    choice: &ProfileChoice,
    surroundings: Arc<dyn Surroundings>,
    show: Show,
    register: impl FnOnce(&ProfileChoice),
) {
    register(choice);
    let (app, choice) = (app.clone(), choice.clone());
    async_runtime::spawn(async move {
        let reading = app.clone();
        let read = async_runtime::spawn_blocking(move || {
            data_directory(&reading).map(|folder| (folder, name(&choice, computer_name())))
        });
        let Ok(Some((folder, device_name))) = read.await else {
            return log(Problem::Unavailable.code());
        };
        let connector = Connector::open(Setup {
            surroundings: surroundings.clone(),
            clipboard: app.state::<Arc<dyn Clipboard>>().inner().clone(),
            folder,
            device_name,
            now: Now::system(),
            pace: PACE,
        })
        .await;
        app.manage(Intake::new(connector, show));
        let (opening, asking) = (app.clone(), app.clone());
        app.manage(PairingDoor::new(
            move || open(&opening),
            move || stage(&asking) == Stage::Unconfirmed,
        ));
        // The main window may have asked before a device that waits was known here.
        surroundings.changed();
        // Showing one waits for its window.
        let _ = async_runtime::spawn_blocking(move || take_link(&app)).await;
    });
}

fn open<R: Runtime>(app: &AppHandle<R>) -> Result<(), &'static str> {
    app.state::<Intake>().open(&app.state::<PendingLink>())
}

/// Shows the newest link and waits for its window. One that comes before [`start`] has finished waits
/// for that.
pub(crate) fn take_link<R: Runtime>(app: &AppHandle<R>) {
    if let Some(intake) = app.try_state::<Intake>()
        && let Err(code) = intake.link(&app.state::<PendingLink>())
    {
        log(code);
    }
}

/// How far the pairing is, for the state that the main window may read.
pub fn stage<R: Runtime>(app: &AppHandle<R>) -> Stage {
    app.try_state::<Intake>()
        .map_or(Stage::None, |intake| intake.connector().stage())
}

/// For the moments in which the hub's answer may have changed unseen, as after a sleep.
pub fn ask_now<R: Runtime>(app: &AppHandle<R>) {
    if let Some(intake) = app.try_state::<Intake>() {
        intake.connector().ask_now();
    }
}

fn name(choice: &ProfileChoice, computer: Option<String>) -> String {
    let computer = device_name(&computer.unwrap_or_default());
    match choice {
        ProfileChoice::Default => computer,
        ProfileChoice::Named(profile) => {
            let computer: String = computer.chars().take(LONGEST_COMPUTER_NAME).collect();
            format!("{} ({})", computer.trim_end(), profile.as_str())
        }
    }
}

#[cfg(windows)]
fn computer_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

#[cfg(target_os = "macos")]
fn computer_name() -> Option<String> {
    use std::process::{Command, Stdio};

    let answer = Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let name = String::from_utf8(answer.stdout).ok()?;
    answer.status.success().then_some(name)
}

#[cfg(target_os = "linux")]
fn computer_name() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/hostname").ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::ProfileName;

    #[test]
    fn a_named_profile_is_told_apart_on_the_hubs_screen() {
        let work = ProfileChoice::Named(ProfileName::new("work").unwrap());
        let long = "a".repeat(80);
        for (choice, computer, expected) in [
            (&ProfileChoice::Default, Some("DESK\n"), "DESK"),
            (&ProfileChoice::Default, None, "Computer"),
            (&work, Some("Kitchen Mac"), "Kitchen Mac (work)"),
            (&work, None, "Computer (work)"),
            (&work, Some(&*long), "aaaaaaaaaaaaaaaaaaaaaaaaaaaa (work)"),
        ] {
            assert_eq!(name(choice, computer.map(str::to_owned)), expected);
        }
    }

    #[test]
    fn this_computer_has_a_name() {
        let found = computer_name().is_some_and(|name| !name.trim().is_empty());
        // Nobody has to name a Mac.
        let nameless = cfg!(target_os = "macos");
        assert!(found || nameless);
    }
}
