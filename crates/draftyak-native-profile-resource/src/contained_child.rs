//! A child process that ends, together with everything it started, when its owner ends it or dies.

use std::ffi::OsString;
use std::io::{self, ErrorKind};
use std::path::PathBuf;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[allow(unsafe_code)]
#[path = "contained_child/unix.rs"]
mod platform;
#[cfg(windows)]
#[allow(unsafe_code)]
#[path = "contained_child/windows.rs"]
mod platform;

use platform::Containment;

const POLL: Duration = Duration::from_millis(10);
const DROP_WITHIN: Duration = Duration::from_secs(5);

/// What to start. The child gets exactly this environment and nothing of the caller's.
pub struct ContainedCommand {
    pub program: PathBuf,
    pub arguments: Vec<OsString>,
    pub environment: Vec<(OsString, OsString)>,
    pub directory: PathBuf,
}

/// Dropping it ends the child. If this process dies first, Windows ends the child at once. On macOS
/// and Linux the child's input ends, and a watcher process ends the child if it hasn't finished
/// after four seconds.
///
/// On Linux, start it from a thread that outlives the child: the kernel also asks the child to end,
/// with SIGTERM, when the thread that started it exits.
#[must_use = "dropping a contained child ends it"]
pub struct ContainedChild {
    child: Child,
    containment: Containment,
    ended: bool,
}

impl ContainedChild {
    /// Starts the command without a shell, with all three standard streams piped.
    pub fn spawn(command: &ContainedCommand) -> io::Result<Self> {
        if !command.program.is_absolute() || !command.directory.is_absolute() {
            return Err(ErrorKind::InvalidInput.into());
        }
        let mut prepared = Command::new(&command.program);
        prepared
            .args(&command.arguments)
            .env_clear()
            .envs(command.environment.iter().cloned())
            .current_dir(&command.directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (child, containment) = Containment::start(prepared)?;
        Ok(Self {
            child,
            containment,
            ended: false,
        })
    }

    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr.take()
    }

    /// The child's exit status, or `None` while it runs. Fails when its containment was lost.
    pub fn poll_exit(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        if status.is_none() {
            self.containment.check()?;
        }
        Ok(status)
    }

    /// Ends the child and everything it started, and waits until all of it is gone.
    pub fn end(&mut self, within: Duration) -> io::Result<ExitStatus> {
        let deadline = Instant::now() + within;
        if !self.ended {
            self.containment.end(&mut self.child, deadline)?;
            self.ended = true;
        }
        wait_until(&mut self.child, deadline)
    }
}

impl Drop for ContainedChild {
    fn drop(&mut self) {
        if !self.ended {
            let _ = self.end(DROP_WITHIN);
        }
    }
}

fn wait_until(child: &mut Child, deadline: Instant) -> io::Result<ExitStatus> {
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        pause(deadline)?;
    }
}

fn pause(deadline: Instant) -> io::Result<()> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(ErrorKind::TimedOut.into());
    }
    std::thread::sleep(left.min(POLL));
    Ok(())
}

#[cfg(test)]
mod tests;
