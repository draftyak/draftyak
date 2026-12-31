use std::io::{self, ErrorKind, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::time::Instant;

use rustix::io::Errno;
use rustix::process::{
    Pid, Signal, WaitId, WaitIdOptions, getpgid, kill_process_group, test_kill_process_group,
    waitid,
};

use super::{pause, wait_until};

// Reads the child's id and then waits for the end of its input, which comes when this process
// closes the pipe or dies. From then on the child has four seconds to finish: systemd may kill
// what is left of an app after five. The trap on EXIT ends the whole process group, also when the
// shell can't go on. Only `sleep` isn't built into the shell.
const WATCHER: &str = r#"
trap '' HUP INT TERM
trap 'kill -KILL 0' EXIT
read -r child
read -r line
for half in 1 2 3 4 5 6 7 8; do
    kill -0 "$child" && /bin/sleep 0.5 || break
done
"#;

/// A process group led by a small watcher. The child joins the group, so the watcher can end the
/// child and what it started even when they ignore the end of their own input.
pub(super) struct Containment {
    watcher: Child,
    pub(super) group: Pid,
    signalled: bool,
    // The watcher ends the group soon after this closes.
    lifeline: Option<ChildStdin>,
}

impl Containment {
    pub(super) fn start(mut command: Command) -> io::Result<(Child, Self)> {
        let mut watcher = Command::new("/bin/sh")
            .args(["-c", WATCHER])
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()?;
        let mut containment = Self {
            group: Pid::from_child(&watcher),
            lifeline: watcher.stdin.take(),
            watcher,
            signalled: false,
        };
        command.process_group(containment.group.as_raw_nonzero().get());
        #[cfg(target_os = "linux")]
        end_with_starting_thread(&mut command);
        let started = command.spawn().and_then(|mut child| {
            let admitted = containment.admit(&child);
            if admitted.is_err() {
                let _ = child.kill();
                let _ = child.wait();
            }
            admitted.map(|()| child)
        });
        if started.is_err() {
            let _ = kill_process_group(containment.group, Signal::KILL);
            let _ = containment.watcher.wait();
        }
        started.map(|child| (child, containment))
    }

    fn admit(&mut self, child: &Child) -> io::Result<()> {
        match getpgid(Some(Pid::from_child(child))) {
            Ok(group) if group == self.group => {}
            // macOS no longer names the group of a child that has already exited.
            Err(Errno::SRCH) => {}
            _ => return Err(ErrorKind::PermissionDenied.into()),
        }
        let lifeline = self.lifeline.as_mut().ok_or(ErrorKind::BrokenPipe)?;
        writeln!(lifeline, "{}", child.id())
    }

    pub(super) fn check(&mut self) -> io::Result<()> {
        // The watcher stays unreaped, which keeps its process group id from being reused.
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
        match waitid(WaitId::Pid(self.group), options)? {
            None => Ok(()),
            Some(_) => Err(ErrorKind::BrokenPipe.into()),
        }
    }

    pub(super) fn end(&mut self, child: &mut Child, deadline: Instant) -> io::Result<()> {
        if !self.signalled {
            nobody_left(kill_process_group(self.group, Signal::KILL))?;
            wait_until(child, deadline)?;
            // Once more for a process that was just being started, while the unreaped watcher still
            // reserves the id.
            nobody_left(kill_process_group(self.group, Signal::KILL))?;
            self.signalled = true;
        }
        wait_until(&mut self.watcher, deadline)?;
        while !nobody_left(test_kill_process_group(self.group))? {
            pause(deadline)?;
        }
        Ok(())
    }
}

/// Whether signalling a group found no running process in it.
fn nobody_left(signalled: Result<(), Errno>) -> io::Result<bool> {
    match signalled {
        Ok(()) => Ok(false),
        Err(Errno::SRCH) => Ok(true),
        // macOS answers this when only processes that have already ended are left.
        Err(Errno::PERM) if cfg!(target_os = "macos") => Ok(true),
        Err(error) => Err(error.into()),
    }
}

#[cfg(target_os = "linux")]
fn end_with_starting_thread(command: &mut Command) {
    let parent = rustix::process::getpid();
    let prepare = move || {
        rustix::process::set_parent_process_death_signal(Some(Signal::TERM))?;
        if rustix::process::getppid() == Some(parent) {
            Ok(())
        } else {
            Err(Errno::SRCH.into())
        }
    };
    // SAFETY: the closure runs between fork and exec. It only makes two system calls and builds
    // errors from their numbers, without allocating or taking a lock.
    unsafe { command.pre_exec(prepare) };
}
