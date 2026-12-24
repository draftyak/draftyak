use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command};
use std::ptr::{null, null_mut};
use std::time::Instant;

use windows_sys::Win32::Foundation::{ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
};
use windows_sys::core::BOOL;

use super::pause;

/// A job object that ends its processes when its only handle closes, which also happens when this
/// process dies. Its processes can't leave it.
pub(super) struct Containment {
    job: OwnedHandle,
}

impl Containment {
    pub(super) fn start(mut command: Command) -> io::Result<(Child, Self)> {
        let containment = Self::new()?;
        let mut child = command
            .creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW)
            .spawn()?;
        if let Err(error) = containment.admit(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok((child, containment))
    }

    fn new() -> io::Result<Self> {
        // SAFETY: null attributes create an unnamed job whose handle no child inherits.
        let job = owned(unsafe { CreateJobObjectW(null(), null()) })?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the pointer and size describe `limits`, which outlives this synchronous call.
        check(unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            )
        })?;
        Ok(Self { job })
    }

    // The child is suspended until it is in the job, so nothing it starts can be outside.
    fn admit(&self, child: &Child) -> io::Result<()> {
        // SAFETY: both handles are owned by live values for the whole call.
        check(unsafe {
            AssignProcessToJobObject(self.job.as_raw_handle(), child.as_raw_handle())
        })?;
        resume(child.id())
    }

    pub(super) fn check(&mut self) -> io::Result<()> {
        Ok(())
    }

    pub(super) fn end(&mut self, _child: &mut Child, deadline: Instant) -> io::Result<()> {
        // SAFETY: the job handle is owned by `self`, and only the child's processes are in the job.
        check(unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) })?;
        while self.running_processes()? != 0 {
            pause(deadline)?;
        }
        Ok(())
    }

    fn running_processes(&self) -> io::Result<u32> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the pointer and size describe `accounting`, which outlives this synchronous call.
        check(unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut accounting).cast(),
                size_of_val(&accounting) as u32,
                null_mut(),
            )
        })?;
        Ok(accounting.ActiveProcesses)
    }
}

fn check(succeeded: BOOL) -> io::Result<()> {
    if succeeded == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn owned(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: every caller passes the fresh result of a call that returns a handle it now owns.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

// The standard library keeps the main thread's handle to itself, so this finds the thread again.
// Security products can add threads of their own; those aren't suspended, and resuming them is a
// no-op.
fn resume(process: u32) -> io::Result<()> {
    // SAFETY: the call takes no pointer and returns a new handle.
    let snapshot = owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) })?;
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut resumed = false;
    // SAFETY: `entry` is writable and carries its own size, as the call requires.
    check(unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) })?;
    loop {
        if entry.th32OwnerProcessID == process {
            // SAFETY: the call takes no pointer and returns a new handle or null.
            let thread =
                owned(unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) })?;
            // SAFETY: the thread handle is owned and has the access this call needs.
            match unsafe { ResumeThread(thread.as_raw_handle()) } {
                u32::MAX => return Err(io::Error::last_os_error()),
                1 => resumed = true,
                _ => {}
            }
        }
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        // SAFETY: as for the first entry.
        if let Err(error) = check(unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) }) {
            if error.raw_os_error() != Some(ERROR_NO_MORE_FILES as i32) {
                return Err(error);
            }
            break;
        }
    }
    if resumed {
        Ok(())
    } else {
        Err(io::ErrorKind::NotFound.into())
    }
}
