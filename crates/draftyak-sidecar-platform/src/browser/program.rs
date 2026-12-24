//! A fixed program of the system that takes one address as its only argument. No shell is involved.

use std::io;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

/// A program may stay as long as the browser it became, so it isn't waited for any longer.
const ENDING: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Ran {
    /// The exit code, unless a signal ended the program.
    Ended(Option<i32>),
    StillRunning,
}

fn command(program: &str, address: &str) -> Command {
    let mut command = Command::new(program);
    command
        .arg(address)
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // The browser outlives a signal to this app's group.
        .process_group(0);
    command
}

pub(super) fn run(program: &str, address: &str) -> io::Result<Ran> {
    wait(command(program, address).spawn()?, ENDING)
}

/// The thread also takes in the end of a program that runs on, so that the system can forget it.
fn wait(mut child: Child, limit: Duration) -> io::Result<Ran> {
    let (ended, end) = mpsc::channel();
    thread::Builder::new()
        .name("open-address".into())
        .spawn(move || {
            let _ = ended.send(child.wait());
        })?;
    match end.recv_timeout(limit) {
        Ok(status) => Ok(Ran::Ended(status?.code())),
        Err(_) => Ok(Ran::StillRunning),
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;
    use std::io::ErrorKind;
    use std::path::Path;
    use std::process::Command;
    use std::time::Duration;

    use super::{Ran, command, run, wait};

    #[test]
    fn a_hostile_address_is_the_only_argument() {
        let hostile = "https://a.example/%22%20--flag?a='&b=$(c);*!%PATH%#--d";
        let command = command("/usr/bin/true", hostile);
        assert_eq!(command.get_program(), "/usr/bin/true");
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [OsStr::new(hostile)]
        );
        assert_eq!(command.get_current_dir(), Some(Path::new("/")));
    }

    #[test]
    fn the_end_of_a_program_is_told_apart_from_one_that_runs_on() {
        let address = "https://a.example/";
        assert_eq!(run("/usr/bin/true", address).unwrap(), Ran::Ended(Some(0)));
        assert_eq!(run("/usr/bin/false", address).unwrap(), Ran::Ended(Some(1)));
        assert_eq!(
            run("/nonexistent/browser", address).unwrap_err().kind(),
            ErrorKind::NotFound
        );
        let sleeping = Command::new("/bin/sleep").arg("1").spawn().unwrap();
        assert_eq!(
            wait(sleeping, Duration::from_millis(50)).unwrap(),
            Ran::StillRunning
        );
    }
}
