//! The profile directory on Linux and macOS. Every folder from `/` down is opened relative to its
//! parent, without following links, and stays open. Each check compares the open folders with what
//! their names lead to now.

use super::owner::{
    NativeProfileResourceError as ResourceError, PolicyCheckFailure, check_policy_paths,
};
use crate::instance_channel::Address;
use rustix::fs::{self as posix, AtFlags, FileType, Mode, OFlags, Stat};
use rustix::process::geteuid;
use std::ffi::OsString;
use std::fmt;
use std::fs::File;
use std::mem::ManuallyDrop;
use std::os::fd::IntoRawFd;
use std::path::{Component, Path, PathBuf};

pub(super) const LOCK_NAME: &str = "native-profile.lock";

#[cfg(target_os = "macos")]
fn verify_platform_permissions(file: &File) -> Result<(), ResourceError> {
    use super::macos_acl::MacPermissionError;
    super::macos_acl::verify(file).map_err(|error| match error {
        MacPermissionError::Unavailable => ResourceError::AclUnavailable,
        MacPermissionError::PermissionDenied => ResourceError::PermissionDenied,
        MacPermissionError::Changed => ResourceError::Changed,
        MacPermissionError::CleanupUncertain => ResourceError::CloseUncertain,
    })
}

#[cfg(not(target_os = "macos"))]
fn verify_platform_permissions(_file: &File) -> Result<(), ResourceError> {
    Ok(())
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Phase {
    Acquiring,
    Active,
    Retired,
    Disposed,
    CloseUncertain,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum LockState {
    Unlocked,
    MaybeHeld,
    Held,
}

#[derive(Clone, Copy, Eq, PartialEq)]
#[cfg_attr(not(test), allow(dead_code))]
enum Preparation {
    ExistingOnly,
    FinalLeaf,
    NativeLocation,
}

#[derive(Clone, Copy, Eq, PartialEq)]
struct Identity {
    device: u64,
    inode: u64,
    mode: u32,
    uid: u32,
    gid: u32,
}

impl Identity {
    #[allow(
        clippy::unnecessary_cast,
        reason = "Linux and macOS use different types for these fields"
    )]
    fn of(stat: &Stat) -> Self {
        Self {
            device: stat.st_dev as u64,
            inode: stat.st_ino as u64,
            mode: stat.st_mode as u32,
            uid: stat.st_uid as u32,
            gid: stat.st_gid as u32,
        }
    }
}

// Only `close_once` closes it. Dropping it leaves the file open.
struct HeldFile(Option<ManuallyDrop<File>>);

impl HeldFile {
    fn new(file: File) -> Self {
        Self(Some(ManuallyDrop::new(file)))
    }

    fn get(&self) -> Result<&File, ResourceError> {
        self.0.as_deref().ok_or(ResourceError::Retired)
    }

    fn close_once(&mut self) -> Result<(), ResourceError> {
        let Some(file) = self.0.take() else {
            return Ok(());
        };
        let raw = ManuallyDrop::into_inner(file).into_raw_fd();
        // SAFETY: this slot was the only owner and is empty now, so nothing else uses the number.
        // It's invalid afterwards even if the call fails, and nothing closes it again.
        unsafe { rustix::io::try_close(raw) }.map_err(|_| ResourceError::CloseUncertain)
    }
}

struct Directory {
    name: Option<OsString>,
    file: HeldFile,
    identity: Option<Identity>,
}

pub(super) struct UnixProfileResource {
    spelling: PathBuf,
    canonical: Option<PathBuf>,
    directories: Vec<Directory>,
    target_depth: usize,
    euid: u32,
    lock: Option<HeldFile>,
    lock_identity: Option<Identity>,
    lock_state: LockState,
    phase: Phase,
}

pub(super) struct UnixAcquireFailure {
    error: ResourceError,
    retained: Option<Box<UnixProfileResource>>,
}

impl fmt::Debug for UnixProfileResource {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("UnixProfileResource(..)")
    }
}

impl fmt::Debug for UnixAcquireFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UnixAcquireFailure")
            .field("error", &self.error)
            .finish()
    }
}

impl UnixAcquireFailure {
    pub(super) fn error(&self) -> ResourceError {
        self.error
    }

    pub(super) fn instance_address(&self) -> Option<Address> {
        self.retained.as_ref()?.instance_address()
    }

    pub(super) fn dispose(&mut self) -> Result<(), ResourceError> {
        match self.retained.as_mut() {
            Some(resource) => resource.dispose(),
            None => Ok(()),
        }
    }
}

impl UnixProfileResource {
    pub(super) fn acquire(directory: &Path) -> Result<Self, UnixAcquireFailure> {
        Self::acquire_path(directory, Preparation::NativeLocation)
    }

    #[cfg(test)]
    pub(super) fn acquire_directory(path: &Path) -> Result<Self, UnixAcquireFailure> {
        Self::acquire_path(path, Preparation::ExistingOnly)
    }

    #[cfg(test)]
    pub(super) fn prepare_directory(path: &Path) -> Result<Self, UnixAcquireFailure> {
        Self::acquire_path(path, Preparation::FinalLeaf)
    }

    fn acquire_path(path: &Path, preparation: Preparation) -> Result<Self, UnixAcquireFailure> {
        let failure = |error| UnixAcquireFailure {
            error,
            retained: None,
        };
        if !super::is_supported_location(path) || path.to_str().is_none() {
            return Err(failure(ResourceError::InvalidPath));
        }
        let names: Vec<OsString> = path
            .components()
            .filter_map(|part| match part {
                Component::Normal(name) => Some(name.to_owned()),
                _ => None,
            })
            .collect();
        let mut resource = Self {
            spelling: path.to_owned(),
            canonical: None,
            directories: Vec::with_capacity(names.len() + 1),
            target_depth: names.len(),
            euid: geteuid().as_raw(),
            lock: None,
            lock_identity: None,
            lock_state: LockState::Unlocked,
            phase: Phase::Acquiring,
        };
        match resource.open_resources(names, preparation) {
            Ok(()) => {
                resource.phase = Phase::Active;
                Ok(resource)
            }
            Err(error) => {
                resource.fence_error(error);
                Err(UnixAcquireFailure {
                    error,
                    retained: Some(Box::new(resource)),
                })
            }
        }
    }

    fn check_policy(&self, canonical: &Path) -> Result<(), ResourceError> {
        check_policy_paths(&self.spelling, canonical, self.euid)
            .map_err(|PolicyCheckFailure::Policy(error)| error)
    }

    fn open_resources(
        &mut self,
        names: Vec<OsString>,
        preparation: Preparation,
    ) -> Result<(), ResourceError> {
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let root = posix::open("/", flags, Mode::empty()).map_err(|_| ResourceError::Io)?;
        self.directories.push(Directory {
            name: None,
            file: HeldFile::new(File::from(root)),
            identity: None,
        });
        self.record_directory(0)?;
        let mut parent_path = PathBuf::from("/");
        for (offset, name) in names.iter().enumerate() {
            let final_leaf = offset + 1 == self.target_depth;
            self.verify_open_directories()?;
            if final_leaf && preparation != Preparation::ExistingOnly {
                self.prepare_leaf(name.as_os_str())?;
            }
            let retained_name = name.to_owned();
            let parent = self
                .directories
                .last()
                .ok_or(ResourceError::Changed)?
                .file
                .get()?;
            let mut prepared_base = false;
            let child = match posix::openat(parent, name.as_os_str(), flags, Mode::empty()) {
                Ok(child) => child,
                Err(error)
                    if error == rustix::io::Errno::NOENT
                        && !final_leaf
                        && preparation == Preparation::NativeLocation =>
                {
                    self.prepare_native_component(&parent_path, &names[offset..])?;
                    prepared_base = true;
                    let parent = self
                        .directories
                        .last()
                        .ok_or(ResourceError::Changed)?
                        .file
                        .get()?;
                    posix::openat(parent, name.as_os_str(), flags, Mode::empty())
                        .map_err(|_| ResourceError::Io)?
                }
                Err(_) => return Err(ResourceError::Io),
            };
            self.directories.push(Directory {
                name: Some(retained_name),
                file: HeldFile::new(File::from(child)),
                identity: None,
            });
            self.record_directory(self.directories.len() - 1)?;
            if prepared_base {
                // Someone else may have created it in the meantime.
                let actual = self
                    .directories
                    .last()
                    .and_then(|directory| directory.identity)
                    .ok_or(ResourceError::Changed)?;
                if actual.uid != self.euid || actual.mode & 0o7777 != 0o700 {
                    return Err(ResourceError::PermissionDenied);
                }
            }
            parent_path.push(name);
        }
        self.verify_directories()?;
        let canonical =
            std::fs::canonicalize(&self.spelling).map_err(|_| ResourceError::InvalidPath)?;
        self.verify_directories()?;
        self.check_policy(&canonical)?;
        self.canonical = Some(canonical);
        self.verify_directories()?;
        self.open_lock()?;
        self.verify_current()
    }

    fn prepare_native_component(
        &mut self,
        parent_path: &Path,
        remaining: &[OsString],
    ) -> Result<(), ResourceError> {
        self.verify_open_directories()?;
        let parent = self.directories.last().ok_or(ResourceError::Changed)?;
        if parent.identity.ok_or(ResourceError::Changed)?.uid != self.euid {
            return Err(ResourceError::UntrustedAncestor);
        }
        let mut canonical_target =
            std::fs::canonicalize(parent_path).map_err(|_| ResourceError::InvalidPath)?;
        self.verify_open_directories()?;
        for name in remaining {
            canonical_target.push(name);
        }
        // The whole path is checked before the first folder of it is created.
        self.check_policy(&canonical_target)?;
        self.verify_open_directories()?;
        let name = remaining.first().ok_or(ResourceError::InvalidPath)?;
        let parent = self
            .directories
            .last()
            .ok_or(ResourceError::Changed)?
            .file
            .get()?;
        match posix::mkdirat(
            parent,
            name.as_os_str(),
            Mode::RUSR | Mode::WUSR | Mode::XUSR,
        ) {
            Ok(()) => {}
            Err(error) if error == rustix::io::Errno::EXIST => {}
            Err(_) => return Err(ResourceError::Io),
        }
        self.verify_open_directories()
    }

    fn prepare_leaf(&mut self, name: &std::ffi::OsStr) -> Result<(), ResourceError> {
        self.verify_open_directories()?;
        let parent_path = self.spelling.parent().ok_or(ResourceError::InvalidPath)?;
        let canonical_parent =
            std::fs::canonicalize(parent_path).map_err(|_| ResourceError::InvalidPath)?;
        self.verify_open_directories()?;
        self.check_policy(&canonical_parent.join(name))?;
        let parent = self
            .directories
            .last()
            .ok_or(ResourceError::Changed)?
            .file
            .get()?;
        match posix::mkdirat(parent, name, Mode::RUSR | Mode::WUSR | Mode::XUSR) {
            Ok(()) => {}
            // What exists is never changed. The checks after opening it decide.
            Err(error) if error == rustix::io::Errno::EXIST => {}
            Err(_) => return Err(ResourceError::Io),
        }
        self.verify_open_directories()
    }

    fn check_directory(&self, stat: &Stat, index: usize) -> Result<(), ResourceError> {
        if !FileType::from_raw_mode(stat.st_mode).is_dir() {
            return Err(ResourceError::Changed);
        }
        let Identity { uid, mode, .. } = Identity::of(stat);
        if index == self.target_depth {
            if uid != self.euid || mode & 0o7777 != 0o700 {
                return Err(ResourceError::PermissionDenied);
            }
        } else if (uid != 0 && uid != self.euid) || mode & 0o022 != 0 {
            return Err(ResourceError::UntrustedAncestor);
        }
        Ok(())
    }

    fn record_directory(&mut self, index: usize) -> Result<(), ResourceError> {
        let stat =
            posix::fstat(self.directories[index].file.get()?).map_err(|_| ResourceError::Io)?;
        self.check_directory(&stat, index)?;
        self.directories[index].identity = Some(Identity::of(&stat));
        self.verify_directory(index)
    }

    fn verify_directory(&self, index: usize) -> Result<(), ResourceError> {
        let directory = &self.directories[index];
        let stat = posix::fstat(directory.file.get()?).map_err(|_| ResourceError::Io)?;
        self.check_directory(&stat, index)?;
        verify_platform_permissions(directory.file.get()?)?;
        let expected = directory.identity.ok_or(ResourceError::Changed)?;
        let named = match directory.name.as_ref() {
            Some(name) => posix::statat(
                self.directories[index - 1].file.get()?,
                name.as_os_str(),
                AtFlags::SYMLINK_NOFOLLOW,
            ),
            None => posix::stat("/"),
        }
        .map_err(|_| ResourceError::Changed)?;
        if Identity::of(&stat) != expected || Identity::of(&named) != expected {
            return Err(ResourceError::Changed);
        }
        Ok(())
    }

    fn verify_open_directories(&self) -> Result<(), ResourceError> {
        if geteuid().as_raw() != self.euid
            || self.directories.is_empty()
            || self.directories.len() > self.target_depth + 1
        {
            return Err(ResourceError::Changed);
        }
        for index in 0..self.directories.len() {
            self.verify_directory(index)?;
        }
        if geteuid().as_raw() != self.euid {
            return Err(ResourceError::Changed);
        }
        Ok(())
    }

    fn verify_directories(&self) -> Result<(), ResourceError> {
        if self.directories.len() != self.target_depth + 1 {
            return Err(ResourceError::Changed);
        }
        self.verify_open_directories()
    }

    fn check_lock(&self, stat: &Stat) -> Result<(), ResourceError> {
        let Identity { uid, mode, .. } = Identity::of(stat);
        if !FileType::from_raw_mode(stat.st_mode).is_file()
            || uid != self.euid
            || mode & 0o7777 != 0o600
            || stat.st_nlink != 1
            || stat.st_size != 0
        {
            return Err(ResourceError::PermissionDenied);
        }
        Ok(())
    }

    fn open_lock(&mut self) -> Result<(), ResourceError> {
        self.verify_directories()?;
        let directory = self
            .directories
            .last()
            .ok_or(ResourceError::Changed)?
            .file
            .get()?;
        let flags = OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        let mut before = None;
        let opened = match posix::openat(
            directory,
            LOCK_NAME,
            flags | OFlags::CREATE | OFlags::EXCL,
            Mode::RUSR | Mode::WUSR,
        ) {
            Ok(file) => file,
            Err(error) if error == rustix::io::Errno::EXIST => {
                let named = posix::statat(directory, LOCK_NAME, AtFlags::SYMLINK_NOFOLLOW)
                    .map_err(|_| ResourceError::Changed)?;
                self.check_lock(&named)?;
                before = Some(Identity::of(&named));
                posix::openat(directory, LOCK_NAME, flags, Mode::empty())
                    .map_err(|_| ResourceError::Io)?
            }
            Err(_) => return Err(ResourceError::Io),
        };
        self.lock = Some(HeldFile::new(File::from(opened)));
        let file = self.lock.as_ref().ok_or(ResourceError::Changed)?.get()?;
        let stat = posix::fstat(file).map_err(|_| ResourceError::Io)?;
        self.check_lock(&stat)?;
        verify_platform_permissions(file)?;
        let identity = Identity::of(&stat);
        if before.is_some_and(|expected| expected != identity) {
            return Err(ResourceError::Changed);
        }
        self.lock_identity = Some(identity);
        self.lock_state = LockState::MaybeHeld;
        match file.try_lock() {
            Ok(()) => self.lock_state = LockState::Held,
            Err(std::fs::TryLockError::WouldBlock) => {
                self.lock_state = LockState::Unlocked;
                return Err(ResourceError::InUse);
            }
            Err(std::fs::TryLockError::Error(_)) => return Err(ResourceError::Io),
        }
        Ok(())
    }

    fn verify_current(&mut self) -> Result<(), ResourceError> {
        self.verify_directories()?;
        let canonical =
            std::fs::canonicalize(&self.spelling).map_err(|_| ResourceError::Changed)?;
        if self.canonical.as_ref() != Some(&canonical) {
            return Err(ResourceError::Changed);
        }
        self.check_policy(&canonical)?;
        self.verify_directories()?;
        if self.lock_state != LockState::Held {
            return Err(ResourceError::Retired);
        }
        let file = self.lock.as_ref().ok_or(ResourceError::Changed)?.get()?;
        let held = posix::fstat(file).map_err(|_| ResourceError::Io)?;
        self.check_lock(&held)?;
        verify_platform_permissions(file)?;
        let parent = self
            .directories
            .last()
            .ok_or(ResourceError::Changed)?
            .file
            .get()?;
        let named = posix::statat(parent, LOCK_NAME, AtFlags::SYMLINK_NOFOLLOW)
            .map_err(|_| ResourceError::Changed)?;
        if Some(Identity::of(&held)) != self.lock_identity
            || Identity::of(&named) != Identity::of(&held)
        {
            return Err(ResourceError::Changed);
        }
        if geteuid().as_raw() != self.euid {
            return Err(ResourceError::Changed);
        }
        Ok(())
    }

    pub(super) fn revalidate(&mut self) -> Result<(), ResourceError> {
        if self.phase != Phase::Active {
            return Err(ResourceError::Retired);
        }
        let result = self.verify_current();
        if let Err(error) = result {
            self.fence_error(error);
        }
        result
    }

    fn fence_error(&mut self, error: ResourceError) {
        if error == ResourceError::CloseUncertain {
            self.phase = Phase::CloseUncertain;
        } else {
            self.retire();
        }
    }

    pub(super) fn instance_address(&self) -> Option<Address> {
        self.canonical.as_deref().map(Address::in_directory)
    }

    pub(super) fn retire(&mut self) {
        if matches!(self.phase, Phase::Active | Phase::Acquiring) {
            self.phase = Phase::Retired;
        }
    }

    pub(super) fn dispose(&mut self) -> Result<(), ResourceError> {
        self.retire();
        if self.phase == Phase::Disposed {
            return Ok(());
        }
        if self.phase == Phase::CloseUncertain {
            return Err(ResourceError::CloseUncertain);
        }
        if self.lock_state != LockState::Unlocked {
            let file = self.lock.as_ref().ok_or(ResourceError::Changed)?.get()?;
            file.unlock().map_err(|_| ResourceError::UnlockFailed)?;
            self.lock_state = LockState::Unlocked;
        }
        if let Some(lock) = self.lock.as_mut()
            && let Err(error) = lock.close_once()
        {
            self.phase = Phase::CloseUncertain;
            return Err(error);
        }
        for directory in self.directories.iter_mut().rev() {
            if let Err(error) = directory.file.close_once() {
                self.phase = Phase::CloseUncertain;
                return Err(error);
            }
        }
        self.phase = Phase::Disposed;
        Ok(())
    }
}

impl Drop for UnixProfileResource {
    fn drop(&mut self) {
        // Without `dispose`, the lock stays held until the process ends.
        self.retire();
    }
}

#[cfg(test)]
#[path = "unix_base_tests.rs"]
mod base_tests;
