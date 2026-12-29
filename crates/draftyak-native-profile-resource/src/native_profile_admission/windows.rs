//! The profile directory on Windows. Every folder from the drive's root down is opened relative to
//! its parent, without following reparse points, and stays open. Each check compares the open
//! folders and their permissions with what their names lead to now.

use super::canonical_home::{CanonicalHomeFailure, current_canonical_home};
use super::owner::{
    NativeProfileResourceError as WindowsResourceError, PolicyCheckFailure, check_policy_paths,
    policy_home_spelling,
};
use crate::instance_channel::Address;
use std::ffi::{OsString, c_void};
use std::fmt;
use std::mem::{ManuallyDrop, size_of, size_of_val};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf};
use std::ptr::{addr_of, null, null_mut};
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    FILE_CREATE, FILE_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF, FILE_OPEN_REPARSE_POINT,
    FILE_SYNCHRONOUS_IO_NONALERT, NtCreateFile,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_IO_PENDING, ERROR_LOCK_VIOLATION, ERROR_NO_TOKEN,
    GENERIC_EXECUTE, GENERIC_READ, GetLastError, HANDLE, HLOCAL, LocalFree,
    STATUS_OBJECT_NAME_COLLISION, STATUS_OBJECT_NAME_NOT_FOUND, UNICODE_STRING,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::IO::{IO_STATUS_BLOCK, OVERLAPPED};
use windows_sys::Win32::System::SystemServices::{ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, OpenProcessToken, OpenThreadToken,
};
use windows_sys::Win32::System::WindowsProgramming::{DRIVE_FIXED, GetComputerNameW};

pub(super) const LOCK_NAME: &str = "native-profile.lock";
const MAX_SECURITY_BYTES: usize = 256 * 1024;
const MAX_TOKEN_BYTES: usize = 64 * 1024;
const MAX_ACE_COUNT: usize = 1024;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Phase {
    Building,
    Live,
    Retiring,
    Closed,
    CloseUncertain,
}

#[derive(Clone, Copy, Eq, PartialEq)]
struct FileIdentity {
    volume: u64,
    id: [u8; 16],
}

#[derive(Clone, Eq, PartialEq)]
struct AceStamp {
    kind: u8,
    flags: u8,
    mask: u32,
    sid: Vec<u8>,
}

#[derive(Clone, Eq, PartialEq)]
struct SecurityStamp {
    owner: Vec<u8>,
    control: SECURITY_DESCRIPTOR_CONTROL,
    aces: Vec<AceStamp>,
}

// Only `close_once` closes it, and never twice: after a failed close the number may be in use again.
struct HandleSlot(Option<ManuallyDrop<OwnedHandle>>);

impl HandleSlot {
    fn empty() -> Self {
        Self(None)
    }

    unsafe fn acquired(raw: HANDLE) -> Self {
        Self(Some(ManuallyDrop::new(unsafe {
            OwnedHandle::from_raw_handle(raw)
        })))
    }

    fn raw(&self) -> Result<HANDLE, WindowsResourceError> {
        self.0
            .as_ref()
            .map(|handle| handle.as_raw_handle() as HANDLE)
            .ok_or(WindowsResourceError::Retired)
    }

    fn close_once(&mut self) -> Result<(), WindowsResourceError> {
        let Some(mut handle) = self.0.take() else {
            return Ok(());
        };
        let raw = unsafe { ManuallyDrop::take(&mut handle) }.into_raw_handle();
        if unsafe { CloseHandle(raw as HANDLE) } == 0 {
            Err(WindowsResourceError::CloseUncertain)
        } else {
            Ok(())
        }
    }
}

struct LocalAllocation(HLOCAL);
// SAFETY: the allocation belongs to the process and not to a thread, and this is its only owner.
unsafe impl Send for LocalAllocation {}

// Memory for one lock call. If a call ever stays pending, the system may still write here, so the
// memory is then neither used nor freed again.
struct OperationBuffer {
    buffer: ManuallyDrop<Box<OVERLAPPED>>,
    finished: bool,
}
// SAFETY: the buffer is on the heap and has this one owner, so moving the owner moves no memory.
unsafe impl Send for OperationBuffer {}

impl OperationBuffer {
    fn new() -> Self {
        Self {
            buffer: ManuallyDrop::new(Box::new(unsafe { std::mem::zeroed() })),
            finished: true,
        }
    }
    fn begin(&mut self) -> Result<*mut OVERLAPPED, WindowsResourceError> {
        if !self.finished {
            return Err(WindowsResourceError::CloseUncertain);
        }
        **self.buffer = unsafe { std::mem::zeroed() };
        self.finished = false;
        Ok((&mut **self.buffer) as *mut OVERLAPPED)
    }
    fn completed(&mut self) {
        self.finished = true;
    }
}
impl Drop for OperationBuffer {
    fn drop(&mut self) {
        if self.finished {
            unsafe {
                ManuallyDrop::drop(&mut self.buffer);
            }
        }
    }
}

#[derive(Clone, Copy)]
enum SecurityScope {
    Ancestor,
    Leaf,
}
#[derive(Clone, Copy)]
#[cfg_attr(not(test), allow(dead_code))]
enum DirectoryMode {
    Existing,
    PrepareFinal,
    NativeLocation,
}
#[derive(Clone, Copy, Eq, PartialEq)]
enum OpenOutcome {
    Opened,
    Absent,
    Exists,
}

struct Anchor {
    handle: HandleSlot,
    // One path component, or the drive's root in the NT spelling for the first anchor.
    name: Vec<u16>,
    identity: FileIdentity,
    security: SecurityStamp,
}

pub(super) struct WindowsProfileResource {
    phase: Phase,
    anchors: Vec<Anchor>,
    lock: HandleSlot,
    lock_identity: Option<FileIdentity>,
    lock_security: Option<SecurityStamp>,
    lock_held: bool,
    transient: HandleSlot,
    security_buffer: Option<LocalAllocation>,
    creation_security: Option<LocalAllocation>,
    sid_string: Option<LocalAllocation>,
    operation: OperationBuffer,
    trusted_installer: Option<Vec<u8>>,
    user: Vec<u8>,
    home_failure: Option<ManuallyDrop<CanonicalHomeFailure>>,
    profile_security: Option<SecurityStamp>,
    original: PathBuf,
    canonical: Option<PathBuf>,
    root_volume_guid: Option<Vec<u16>>,
}

pub(super) struct WindowsAcquireFailure {
    error: WindowsResourceError,
    resource: Box<WindowsProfileResource>,
}

impl fmt::Debug for WindowsProfileResource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WindowsProfileResource")
    }
}

impl fmt::Debug for WindowsAcquireFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WindowsAcquireFailure")
    }
}

impl WindowsAcquireFailure {
    pub(super) fn error(&self) -> WindowsResourceError {
        self.error
    }

    pub(super) fn instance_address(&self) -> Option<Address> {
        self.resource.instance_address()
    }

    pub(super) fn dispose(&mut self) -> Result<(), WindowsResourceError> {
        self.resource.dispose()
    }
}

impl WindowsProfileResource {
    pub(super) fn acquire(directory: &Path) -> Result<Self, WindowsAcquireFailure> {
        Self::acquire_path(directory, DirectoryMode::NativeLocation)
    }

    #[cfg(test)]
    pub(super) fn acquire_directory(directory: &Path) -> Result<Self, WindowsAcquireFailure> {
        Self::acquire_path(directory, DirectoryMode::Existing)
    }

    #[cfg(test)]
    pub(super) fn prepare_directory(directory: &Path) -> Result<Self, WindowsAcquireFailure> {
        Self::acquire_path(directory, DirectoryMode::PrepareFinal)
    }

    fn acquire_path(directory: &Path, mode: DirectoryMode) -> Result<Self, WindowsAcquireFailure> {
        let mut resource = Self {
            phase: Phase::Building,
            anchors: Vec::new(),
            lock: HandleSlot::empty(),
            lock_identity: None,
            lock_security: None,
            lock_held: false,
            transient: HandleSlot::empty(),
            security_buffer: None,
            creation_security: None,
            sid_string: None,
            operation: OperationBuffer::new(),
            trusted_installer: None,
            user: Vec::new(),
            home_failure: None,
            profile_security: None,
            original: directory.to_path_buf(),
            canonical: None,
            root_volume_guid: None,
        };
        if let Err(error) = resource.acquire_inner(mode) {
            resource.retire();
            return Err(WindowsAcquireFailure {
                error,
                resource: Box::new(resource),
            });
        }
        resource.phase = Phase::Live;
        Ok(resource)
    }

    fn acquire_inner(&mut self, mode: DirectoryMode) -> Result<(), WindowsResourceError> {
        if !super::is_supported_location(&self.original) {
            return Err(WindowsResourceError::InvalidPath);
        }
        self.user = self.effective_user()?;
        // Without it, folders that the installer owns are refused.
        self.trusted_installer = lookup_trusted_installer().ok();
        let original = self.original.clone();
        let mut components = original.components();
        let drive = match components.next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                std::path::Prefix::Disk(drive) => drive,
                _ => return Err(WindowsResourceError::InvalidPath),
            },
            _ => return Err(WindowsResourceError::InvalidPath),
        };
        if !matches!(components.next(), Some(Component::RootDir)) {
            return Err(WindowsResourceError::InvalidPath);
        }
        let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
        if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
            return Err(WindowsResourceError::UntrustedAncestor);
        }
        let nt_root: Vec<u16> = format!("\\??\\{}:\\", char::from(drive))
            .encode_utf16()
            .collect();
        self.open_transient(null_mut(), &nt_root, OpenKind::Directory)?;
        let identity = file_identity(self.transient.raw()?, Kind::Directory)?;
        self.root_volume_guid = Some(local_root_volume(self.transient.raw()?)?);
        let security = self.read_security(self.transient.raw()?, SecurityScope::Ancestor)?;
        self.anchors.push(Anchor {
            handle: std::mem::replace(&mut self.transient, HandleSlot::empty()),
            name: nt_root,
            identity,
            security,
        });
        let names: Vec<Vec<u16>> = components
            .map(|component| match component {
                Component::Normal(name) => Ok(name.encode_wide().collect()),
                _ => Err(WindowsResourceError::InvalidPath),
            })
            .collect::<Result<_, _>>()?;
        let count = names.len();
        for (index, name) in names.iter().enumerate() {
            valid_component(name)?;
            let parent = self
                .anchors
                .last()
                .ok_or(WindowsResourceError::Io)?
                .handle
                .raw()?;
            let final_leaf = index + 1 == count;
            let native = matches!(mode, DirectoryMode::NativeLocation);
            let kind = if native || (final_leaf && matches!(mode, DirectoryMode::PrepareFinal)) {
                OpenKind::DirectoryIfPresent
            } else {
                OpenKind::Directory
            };
            let mut verify_private = false;
            let mut created = false;
            if self.open_transient(parent, name, kind)? == OpenOutcome::Absent {
                if native {
                    self.verify_native_creation_prefix(&names[index..])?;
                } else {
                    let prospective = final_path(parent)?.join(OsString::from_wide(name));
                    self.check_policy(&prospective)?;
                }
                self.make_creation_security()?;
                if native {
                    self.verify_native_creation_prefix(&names[index..])?;
                } else {
                    self.verify_open_anchors()?;
                }
                let create_kind = if native {
                    OpenKind::NativeDirectoryCreate
                } else {
                    OpenKind::DirectoryCreate
                };
                let outcome = self.open_transient(parent, name, create_kind)?;
                if outcome == OpenOutcome::Exists {
                    // Someone else created it in the meantime. The private permissions are
                    // demanded below in any case.
                    self.verify_native_creation_prefix(&names[index..])?;
                    self.open_transient(parent, name, OpenKind::Directory)?;
                } else {
                    created = true;
                }
                self.free_creation_security()?;
                verify_private = native;
            }
            let identity = file_identity(self.transient.raw()?, Kind::Directory)?;
            if identity.volume != self.anchors[0].identity.volume {
                return Err(WindowsResourceError::Changed);
            }
            let scope = if verify_private {
                SecurityScope::Leaf
            } else {
                SecurityScope::Ancestor
            };
            let security = self.read_security(self.transient.raw()?, scope)?;
            if native && created && security.control & SE_DACL_PROTECTED == 0 {
                return Err(WindowsResourceError::PermissionDenied);
            }
            self.anchors.push(Anchor {
                handle: std::mem::replace(&mut self.transient, HandleSlot::empty()),
                name: name.clone(),
                identity,
                security,
            });
        }
        let directory = self
            .anchors
            .last()
            .ok_or(WindowsResourceError::Io)?
            .handle
            .raw()?;
        self.profile_security = Some(self.read_security(directory, SecurityScope::Leaf)?);
        let canonical = final_path(directory)?;
        self.check_policy(&canonical)?;
        self.canonical = Some(canonical);
        let name: Vec<u16> = LOCK_NAME.encode_utf16().collect();
        self.make_creation_security()?;
        self.verify_open_anchors()?;
        self.open_transient(directory, &name, OpenKind::LockCreate)?;
        self.free_creation_security()?;
        self.lock_identity = Some(file_identity(self.transient.raw()?, Kind::Lock)?);
        let lock_security = self.read_security(self.transient.raw()?, SecurityScope::Leaf)?;
        self.lock_security = Some(lock_security);
        self.lock = std::mem::replace(&mut self.transient, HandleSlot::empty());
        let overlap = self.operation.begin()?;
        if unsafe {
            LockFileEx(
                self.lock.raw()?,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                overlap,
            )
        } == 0
        {
            let error = unsafe { GetLastError() };
            if error == ERROR_IO_PENDING {
                self.phase = Phase::CloseUncertain;
                return Err(WindowsResourceError::CloseUncertain);
            }
            self.operation.completed();
            return Err(if error == ERROR_LOCK_VIOLATION {
                WindowsResourceError::InUse
            } else {
                WindowsResourceError::Io
            });
        }
        self.operation.completed();
        self.lock_held = true;
        self.revalidate_inner()
    }

    // Opens are neutral about the type, and the checks on the handle decide. Creating a folder needs
    // FILE_DIRECTORY_FILE, which can't be combined with FILE_OPEN_REPARSE_POINT, but fails if the
    // name exists.
    fn open_transient(
        &mut self,
        parent: HANDLE,
        name: &[u16],
        kind: OpenKind,
    ) -> Result<OpenOutcome, WindowsResourceError> {
        if self.transient.0.is_some() || name.is_empty() || name.len() > 4096 || name.contains(&0) {
            return Err(WindowsResourceError::InvalidPath);
        }
        let text = UNICODE_STRING {
            Length: (name.len() * 2) as u16,
            MaximumLength: (name.len() * 2) as u16,
            Buffer: name.as_ptr() as *mut u16,
        };
        let attributes = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: parent,
            ObjectName: &text,
            Attributes: 0,
            SecurityDescriptor: self
                .creation_security
                .as_ref()
                .map_or(null(), |allocation| allocation.0.cast()),
            SecurityQualityOfService: null(),
        };
        let lock = matches!(kind, OpenKind::LockCreate | OpenKind::LockProbe);
        let access = if lock {
            FILE_GENERIC_READ | FILE_GENERIC_WRITE
        } else {
            FILE_LIST_DIRECTORY | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL
        };
        // Without write sharing, every rename into a held directory would fail for all programs.
        // Withholding delete sharing is what keeps the held names in place.
        let share = FILE_SHARE_READ | FILE_SHARE_WRITE;
        let mut raw = null_mut();
        let mut io: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
        let status = unsafe {
            NtCreateFile(
                &mut raw,
                access | SYNCHRONIZE,
                &attributes,
                &mut io,
                null(),
                FILE_ATTRIBUTE_NORMAL,
                share,
                match kind {
                    OpenKind::LockCreate => FILE_OPEN_IF,
                    OpenKind::DirectoryCreate | OpenKind::NativeDirectoryCreate => FILE_CREATE,
                    _ => FILE_OPEN,
                },
                FILE_SYNCHRONOUS_IO_NONALERT
                    | if matches!(
                        kind,
                        OpenKind::DirectoryCreate | OpenKind::NativeDirectoryCreate
                    ) {
                        FILE_DIRECTORY_FILE
                    } else {
                        FILE_OPEN_REPARSE_POINT
                    },
                null(),
                0,
            )
        };
        if status == STATUS_OBJECT_NAME_NOT_FOUND && matches!(kind, OpenKind::DirectoryIfPresent) {
            return Ok(OpenOutcome::Absent);
        }
        if status == STATUS_OBJECT_NAME_COLLISION && matches!(kind, OpenKind::NativeDirectoryCreate)
        {
            return Ok(OpenOutcome::Exists);
        }
        if status < 0 {
            return Err(WindowsResourceError::Io);
        }
        if raw.is_null() {
            self.phase = Phase::CloseUncertain;
            return Err(WindowsResourceError::CloseUncertain);
        }
        self.transient = unsafe { HandleSlot::acquired(raw) };
        if status != 0 {
            self.phase = Phase::CloseUncertain;
            return Err(WindowsResourceError::CloseUncertain);
        }
        Ok(OpenOutcome::Opened)
    }

    fn effective_user(&mut self) -> Result<Vec<u8>, WindowsResourceError> {
        if self.transient.0.is_some() {
            return Err(WindowsResourceError::Io);
        }
        let mut raw = null_mut();
        let opened = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut raw) };
        if opened == 0
            && (unsafe { GetLastError() } != ERROR_NO_TOKEN
                || unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0)
        {
            return Err(WindowsResourceError::PermissionDenied);
        }
        if raw.is_null() {
            return Err(WindowsResourceError::Io);
        }
        self.transient = unsafe { HandleSlot::acquired(raw) };
        let result = token_user(self.transient.raw()?);
        self.close_transient()?;
        result
    }

    fn read_security(
        &mut self,
        handle: HANDLE,
        scope: SecurityScope,
    ) -> Result<SecurityStamp, WindowsResourceError> {
        if self.security_buffer.is_some() {
            return Err(WindowsResourceError::Io);
        }
        let mut owner: PSID = null_mut();
        let mut acl: *mut ACL = null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        let status = unsafe {
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                null_mut(),
                &mut acl,
                null_mut(),
                &mut descriptor,
            )
        };
        if status != 0 {
            return Err(WindowsResourceError::PermissionDenied);
        }
        if descriptor.is_null() {
            return Err(WindowsResourceError::PermissionDenied);
        }
        self.security_buffer = Some(LocalAllocation(descriptor as HLOCAL));
        let result = security_stamp(
            descriptor,
            owner,
            acl,
            &self.user,
            self.trusted_installer.as_deref(),
            scope,
        );
        self.free_security()?;
        result
    }

    fn free_security(&mut self) -> Result<(), WindowsResourceError> {
        if free_allocation(&mut self.security_buffer).is_err() {
            self.retire();
            return Err(WindowsResourceError::Io);
        }
        Ok(())
    }

    fn free_creation_security(&mut self) -> Result<(), WindowsResourceError> {
        if free_allocation(&mut self.creation_security).is_err()
            || free_allocation(&mut self.sid_string).is_err()
        {
            self.retire();
            return Err(WindowsResourceError::Io);
        }
        Ok(())
    }

    fn make_creation_security(&mut self) -> Result<(), WindowsResourceError> {
        if self.creation_security.is_some() || self.sid_string.is_some() {
            return Err(WindowsResourceError::Io);
        }
        // The API needs an aligned SID.
        let mut aligned = vec![0u32; self.user.len().div_ceil(size_of::<u32>())];
        unsafe {
            std::ptr::copy_nonoverlapping(
                self.user.as_ptr(),
                aligned.as_mut_ptr().cast::<u8>(),
                self.user.len(),
            );
        }
        let mut sid_text = null_mut();
        if unsafe { ConvertSidToStringSidW(aligned.as_mut_ptr().cast(), &mut sid_text) } == 0
            || sid_text.is_null()
        {
            return Err(WindowsResourceError::PermissionDenied);
        }
        self.sid_string = Some(LocalAllocation(sid_text.cast()));
        // A SID has at most 15 parts, so its text always fits into 256 units.
        let mut units = Vec::new();
        let mut terminated = false;
        for index in 0..256 {
            let unit = unsafe { sid_text.add(index).read() };
            if unit == 0 {
                terminated = true;
                break;
            }
            units.push(unit);
        }
        let sid = String::from_utf16(&units).map_err(|_| WindowsResourceError::PermissionDenied)?;
        if !sid.starts_with("S-1-")
            || sid.len() > 256
            || !sid
                .bytes()
                .skip(2)
                .all(|byte| byte.is_ascii_digit() || byte == b'-')
            || !terminated
        {
            return Err(WindowsResourceError::PermissionDenied);
        }
        let text: Vec<u16> = format!("O:{sid}D:P(A;;FA;;;{sid})")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut descriptor = null_mut();
        let mut bytes = 0;
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                &mut bytes,
            )
        } == 0
            || descriptor.is_null()
        {
            return Err(WindowsResourceError::PermissionDenied);
        }
        self.creation_security = Some(LocalAllocation(descriptor));
        if bytes == 0 || bytes as usize > MAX_SECURITY_BYTES {
            return Err(WindowsResourceError::PermissionDenied);
        }
        Ok(())
    }

    fn close_transient(&mut self) -> Result<(), WindowsResourceError> {
        if self.transient.close_once().is_err() {
            self.phase = Phase::CloseUncertain;
            Err(WindowsResourceError::CloseUncertain)
        } else {
            Ok(())
        }
    }

    fn check_policy(&mut self, canonical: &Path) -> Result<(), WindowsResourceError> {
        if self.home_failure.is_some() || self.phase == Phase::CloseUncertain {
            return Err(WindowsResourceError::CloseUncertain);
        }
        let result = check_policy_paths(&self.original, canonical, &self.user);
        match result {
            Ok(()) => Ok(()),
            Err(PolicyCheckFailure::Policy(error)) => Err(error),
            Err(PolicyCheckFailure::Home(failure)) => Err(self.keep_home_failure(failure)),
        }
    }

    fn keep_home_failure(&mut self, failure: CanonicalHomeFailure) -> WindowsResourceError {
        self.home_failure = Some(ManuallyDrop::new(failure));
        self.phase = Phase::CloseUncertain;
        WindowsResourceError::CloseUncertain
    }

    /// Whether the opened folders lead to a place of the account itself: it owns one of them, or
    /// its home folder is among them. An account that always has full administrator rights needs
    /// the second way, because Windows gives its folders to the administrators' group.
    fn stands_in_own_place(&mut self) -> Result<bool, WindowsResourceError> {
        if self
            .anchors
            .iter()
            .any(|anchor| anchor.security.owner == self.user)
        {
            return Ok(true);
        }
        let home = match current_canonical_home() {
            Ok(home) => home,
            Err(failure) => return Err(self.keep_home_failure(failure)),
        };
        let last = self
            .anchors
            .last()
            .ok_or(WindowsResourceError::Io)?
            .handle
            .raw()?;
        Ok(home
            .as_ref()
            .and_then(|home| home.for_windows_user(&self.user))
            .and_then(policy_home_spelling)
            .is_some_and(|home| final_path(last).is_ok_and(|last| last.starts_with(home))))
    }

    fn verify_native_creation_prefix(
        &mut self,
        remaining: &[Vec<u16>],
    ) -> Result<(), WindowsResourceError> {
        self.verify_open_anchors()?;
        if remaining.is_empty() || !self.stands_in_own_place()? {
            return Err(WindowsResourceError::PermissionDenied);
        }
        let parent = self
            .anchors
            .last()
            .ok_or(WindowsResourceError::Io)?
            .handle
            .raw()?;
        let mut prospective = final_path(parent)?;
        for name in remaining {
            valid_component(name)?;
            prospective.push(OsString::from_wide(name));
        }
        if !super::is_supported_location(&prospective) {
            return Err(WindowsResourceError::InvalidPath);
        }
        // The whole path is checked before the first folder of it is created.
        self.check_policy(&prospective)
    }

    fn verify_open_anchors(&mut self) -> Result<(), WindowsResourceError> {
        if self.effective_user()? != self.user {
            return Err(WindowsResourceError::Changed);
        }
        let root = self
            .anchors
            .first()
            .ok_or(WindowsResourceError::Io)?
            .handle
            .raw()?;
        if Some(&local_root_volume(root)?) != self.root_volume_guid.as_ref() {
            return Err(WindowsResourceError::Changed);
        }
        for index in 0..self.anchors.len() {
            let raw = self.anchors[index].handle.raw()?;
            let expected = self.anchors[index].identity;
            if file_identity(raw, Kind::Directory)? != expected {
                return Err(WindowsResourceError::Changed);
            }
            let security = self.read_security(raw, SecurityScope::Ancestor)?;
            if security != self.anchors[index].security {
                return Err(WindowsResourceError::Changed);
            }
            let name = self.anchors[index].name.clone();
            let parent = if index == 0 {
                null_mut()
            } else {
                self.anchors[index - 1].handle.raw()?
            };
            self.open_transient(parent, &name, OpenKind::Directory)?;
            if file_identity(self.transient.raw()?, Kind::Directory)? != expected {
                return Err(WindowsResourceError::Changed);
            }
            self.close_transient()?;
        }
        Ok(())
    }

    pub(super) fn revalidate(&mut self) -> Result<(), WindowsResourceError> {
        if self.phase != Phase::Live {
            return Err(WindowsResourceError::Retired);
        }
        let result = self.revalidate_inner();
        if result.is_err() {
            self.retire();
        }
        result
    }

    fn revalidate_inner(&mut self) -> Result<(), WindowsResourceError> {
        self.verify_open_anchors()?;
        let directory = self
            .anchors
            .last()
            .ok_or(WindowsResourceError::Io)?
            .handle
            .raw()?;
        if self.read_security(directory, SecurityScope::Leaf)?
            != *self
                .profile_security
                .as_ref()
                .ok_or(WindowsResourceError::Io)?
        {
            return Err(WindowsResourceError::Changed);
        }
        let canonical = final_path(directory)?;
        if Some(&canonical) != self.canonical.as_ref() {
            return Err(WindowsResourceError::Changed);
        }
        self.check_policy(&canonical)?;
        if !self.lock_held
            || file_identity(self.lock.raw()?, Kind::Lock)?
                != self.lock_identity.ok_or(WindowsResourceError::Io)?
        {
            return Err(WindowsResourceError::Changed);
        }
        let name: Vec<u16> = LOCK_NAME.encode_utf16().collect();
        self.open_transient(directory, &name, OpenKind::LockProbe)?;
        if file_identity(self.transient.raw()?, Kind::Lock)?
            != self.lock_identity.ok_or(WindowsResourceError::Io)?
        {
            return Err(WindowsResourceError::Changed);
        }
        self.close_transient()?;
        if self.read_security(self.lock.raw()?, SecurityScope::Leaf)?
            != *self
                .lock_security
                .as_ref()
                .ok_or(WindowsResourceError::Io)?
        {
            return Err(WindowsResourceError::Changed);
        }
        Ok(())
    }

    pub(super) fn instance_address(&self) -> Option<Address> {
        let FileIdentity { volume, id } = self.anchors.last()?.identity;
        Some(Address::for_directory(volume, id, &self.user))
    }

    pub(super) fn retire(&mut self) {
        if matches!(self.phase, Phase::Building | Phase::Live) {
            self.phase = Phase::Retiring;
        }
    }

    pub(super) fn dispose(&mut self) -> Result<(), WindowsResourceError> {
        if let Some(failure) = self.home_failure.as_mut() {
            self.phase = Phase::CloseUncertain;
            let _ = failure.dispose();
            return Err(WindowsResourceError::CloseUncertain);
        }
        if self.phase == Phase::Closed {
            return Ok(());
        }
        self.retire();
        if self.phase == Phase::CloseUncertain {
            return Err(WindowsResourceError::CloseUncertain);
        }
        self.free_security()?;
        self.free_creation_security()?;
        if self.lock_held {
            let overlap = self.operation.begin()?;
            if unsafe { UnlockFileEx(self.lock.raw()?, 0, 1, 0, overlap) } == 0 {
                if unsafe { GetLastError() } == ERROR_IO_PENDING {
                    self.phase = Phase::CloseUncertain;
                    return Err(WindowsResourceError::CloseUncertain);
                }
                self.operation.completed();
                return Err(WindowsResourceError::UnlockFailed);
            }
            self.operation.completed();
            self.lock_held = false;
        }
        self.close_transient()?;
        if self.lock.close_once().is_err() {
            self.phase = Phase::CloseUncertain;
            return Err(WindowsResourceError::CloseUncertain);
        }
        while let Some(anchor) = self.anchors.last_mut() {
            if anchor.handle.close_once().is_err() {
                self.phase = Phase::CloseUncertain;
                return Err(WindowsResourceError::CloseUncertain);
            }
            self.anchors.pop();
        }
        self.phase = Phase::Closed;
        Ok(())
    }
}

impl Drop for WindowsProfileResource {
    fn drop(&mut self) {
        let _ = self.dispose();
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Directory,
    Lock,
}

#[derive(Clone, Copy)]
enum OpenKind {
    Directory,
    DirectoryIfPresent,
    DirectoryCreate,
    NativeDirectoryCreate,
    LockCreate,
    LockProbe,
}

fn file_identity(handle: HANDLE, kind: Kind) -> Result<FileIdentity, WindowsResourceError> {
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK {
        return Err(WindowsResourceError::InvalidPath);
    }
    let mut tag: FILE_ATTRIBUTE_TAG_INFO = unsafe { std::mem::zeroed() };
    let mut standard: FILE_STANDARD_INFO = unsafe { std::mem::zeroed() };
    let mut id: FILE_ID_INFO = unsafe { std::mem::zeroed() };
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileAttributeTagInfo,
            (&mut tag as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            size_of_val(&tag) as u32,
        )
    } == 0
        || unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileStandardInfo,
                (&mut standard as *mut FILE_STANDARD_INFO).cast(),
                size_of_val(&standard) as u32,
            )
        } == 0
        || unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileIdInfo,
                (&mut id as *mut FILE_ID_INFO).cast(),
                size_of_val(&id) as u32,
            )
        } == 0
    {
        return Err(WindowsResourceError::Io);
    }
    if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    if standard.DeletePending != Default::default() {
        return Err(WindowsResourceError::Changed);
    }
    let directory = standard.Directory != Default::default();
    if matches!(kind, Kind::Directory) && !directory {
        return Err(WindowsResourceError::InvalidPath);
    }
    if matches!(kind, Kind::Lock) && (directory || standard.NumberOfLinks != 1) {
        return Err(WindowsResourceError::PermissionDenied);
    }
    Ok(FileIdentity {
        volume: id.VolumeSerialNumber,
        id: id.FileId.Identifier,
    })
}

fn valid_component(name: &[u16]) -> Result<(), WindowsResourceError> {
    if name.is_empty()
        || name.len() > 4096
        || name
            .iter()
            .any(|unit| [0, u16::from(b'\\'), u16::from(b'/'), u16::from(b':')].contains(unit))
        || name == [u16::from(b'.')]
        || name == [u16::from(b'.'), u16::from(b'.')]
    {
        Err(WindowsResourceError::InvalidPath)
    } else {
        Ok(())
    }
}

// Network shares have no volume GUID path, so a share behind a drive letter is refused here.
fn local_root_volume(handle: HANDLE) -> Result<Vec<u16>, WindowsResourceError> {
    let mut output = [0u16; 64];
    let count = unsafe {
        GetFinalPathNameByHandleW(
            handle,
            output.as_mut_ptr(),
            output.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_GUID,
        )
    } as usize;
    if count == 0 || count >= output.len() {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    let text = String::from_utf16(&output[..count])
        .map_err(|_| WindowsResourceError::UntrustedAncestor)?;
    let guid = text
        .strip_prefix(r"\\?\Volume{")
        .and_then(|text| text.strip_suffix(r"}\"))
        .ok_or(WindowsResourceError::UntrustedAncestor)?;
    if guid.len() != 36
        || guid.bytes().enumerate().any(|(index, value)| {
            if [8, 13, 18, 23].contains(&index) {
                value != b'-'
            } else {
                !value.is_ascii_hexdigit()
            }
        })
    {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    Ok(output[..count].to_vec())
}

fn final_path(handle: HANDLE) -> Result<PathBuf, WindowsResourceError> {
    let mut output = vec![0u16; 4097];
    let count = unsafe {
        GetFinalPathNameByHandleW(
            handle,
            output.as_mut_ptr(),
            output.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
        )
    } as usize;
    if count == 0 || count >= output.len() {
        return Err(WindowsResourceError::InvalidPath);
    }
    let text =
        String::from_utf16(&output[..count]).map_err(|_| WindowsResourceError::InvalidPath)?;
    let normal = text
        .strip_prefix("\\\\?\\")
        .ok_or(WindowsResourceError::InvalidPath)?;
    let path = PathBuf::from(normal);
    if !super::is_supported_location(&path) {
        return Err(WindowsResourceError::InvalidPath);
    }
    Ok(path)
}

fn contains(base: usize, length: usize, pointer: usize, bytes: usize) -> bool {
    pointer >= base
        && pointer
            .checked_add(bytes)
            .zip(base.checked_add(length))
            .is_some_and(|(end, limit)| end <= limit)
}

fn copy_sid(sid: PSID, base: usize, length: usize) -> Result<Vec<u8>, WindowsResourceError> {
    if sid.is_null() || !contains(base, length, sid as usize, 8) || unsafe { IsValidSid(sid) } == 0
    {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let bytes = unsafe { GetLengthSid(sid) } as usize;
    if !(8..=68).contains(&bytes) || !contains(base, length, sid as usize, bytes) {
        return Err(WindowsResourceError::PermissionDenied);
    }
    Ok(unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), bytes) }.to_vec())
}

fn token_user(token: HANDLE) -> Result<Vec<u8>, WindowsResourceError> {
    let mut required = 0u32;
    let first = unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut required) };
    if first != 0
        || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER
        || required as usize > MAX_TOKEN_BYTES
        || (required as usize) < size_of::<TOKEN_USER>()
    {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let mut buffer = vec![0usize; (required as usize).div_ceil(size_of::<usize>())];
    let mut returned = required;
    if unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            required,
            &mut returned,
        )
    } == 0
        || returned > required
        || (returned as usize) < size_of::<TOKEN_USER>()
    {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
    copy_sid(user.User.Sid, buffer.as_ptr() as usize, returned as usize)
}

fn security_stamp(
    descriptor: PSECURITY_DESCRIPTOR,
    owner: PSID,
    acl: *mut ACL,
    user: &[u8],
    installer: Option<&[u8]>,
    scope: SecurityScope,
) -> Result<SecurityStamp, WindowsResourceError> {
    if unsafe { IsValidSecurityDescriptor(descriptor) } == 0
        || acl.is_null()
        || unsafe { IsValidAcl(acl) } == 0
    {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let bytes = unsafe { GetSecurityDescriptorLength(descriptor) } as usize;
    if bytes == 0 || bytes > MAX_SECURITY_BYTES {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let base = descriptor as usize;
    let owner_bytes = copy_sid(owner, base, bytes)?;
    if (matches!(scope, SecurityScope::Leaf) && owner_bytes != user)
        || (matches!(scope, SecurityScope::Ancestor)
            && !trusted_sid(owner, &owner_bytes, user, installer))
    {
        return Err(WindowsResourceError::PermissionDenied);
    }
    if !contains(base, bytes, acl as usize, size_of::<ACL>()) {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let header = unsafe { &*acl };
    let acl_bytes = header.AclSize as usize;
    if !contains(base, bytes, acl as usize, acl_bytes)
        || acl_bytes < size_of::<ACL>()
        || header.AceCount as usize > MAX_ACE_COUNT
    {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let mut control = 0;
    let mut revision = 0;
    if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
        return Err(WindowsResourceError::PermissionDenied);
    }
    let mut aces = Vec::with_capacity(header.AceCount as usize);
    for index in 0..header.AceCount {
        let mut pointer: *mut c_void = null_mut();
        if unsafe { GetAce(acl, u32::from(index), &mut pointer) } == 0
            || !contains(
                acl as usize,
                acl_bytes,
                pointer as usize,
                size_of::<ACE_HEADER>(),
            )
        {
            return Err(WindowsResourceError::PermissionDenied);
        }
        let ace = unsafe { &*(pointer.cast::<ACE_HEADER>()) };
        let size = usize::from(ace.AceSize);
        if !contains(acl as usize, acl_bytes, pointer as usize, size)
            || size < std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart) + 8
            || ![ACCESS_ALLOWED_ACE_TYPE as u8, ACCESS_DENIED_ACE_TYPE as u8].contains(&ace.AceType)
        {
            return Err(WindowsResourceError::PermissionDenied);
        }
        let simple = unsafe { &*(pointer.cast::<ACCESS_ALLOWED_ACE>()) };
        let sid = unsafe { addr_of!((*pointer.cast::<ACCESS_ALLOWED_ACE>()).SidStart) } as PSID;
        let sid_bytes = copy_sid(sid, pointer as usize, size)?;
        if ace.AceType == ACCESS_ALLOWED_ACE_TYPE as u8 {
            let trusted = trusted_sid(
                sid,
                &sid_bytes,
                user,
                if matches!(scope, SecurityScope::Ancestor) {
                    installer
                } else {
                    None
                },
            );
            if matches!(scope, SecurityScope::Leaf) && !trusted {
                return Err(WindowsResourceError::PermissionDenied);
            }
            // With these rights others can look and add names of their own, but not replace or
            // delete what's there. Entries that only children inherit don't count here.
            let read_or_sibling_create = FILE_GENERIC_READ
                | FILE_GENERIC_EXECUTE
                | FILE_ADD_FILE
                | FILE_ADD_SUBDIRECTORY
                | GENERIC_READ
                | GENERIC_EXECUTE;
            if matches!(scope, SecurityScope::Ancestor)
                && !trusted
                && ace.AceFlags & INHERIT_ONLY_ACE as u8 == 0
                && simple.Mask & !read_or_sibling_create != 0
            {
                return Err(WindowsResourceError::UntrustedAncestor);
            }
        }
        aces.push(AceStamp {
            kind: ace.AceType,
            flags: ace.AceFlags,
            mask: simple.Mask,
            sid: sid_bytes,
        });
    }
    if aces.is_empty() {
        return Err(WindowsResourceError::PermissionDenied);
    }
    Ok(SecurityStamp {
        owner: owner_bytes,
        control,
        aces,
    })
}

fn trusted_sid(raw: PSID, value: &[u8], user: &[u8], installer: Option<&[u8]>) -> bool {
    value == user
        || installer.is_some_and(|sid| sid == value)
        || unsafe { IsWellKnownSid(raw, WinLocalSystemSid) } != 0
        || unsafe { IsWellKnownSid(raw, WinBuiltinAdministratorsSid) } != 0
}

fn free_allocation(slot: &mut Option<LocalAllocation>) -> Result<(), WindowsResourceError> {
    if let Some(allocation) = slot.as_ref() {
        if !unsafe { LocalFree(allocation.0) }.is_null() {
            return Err(WindowsResourceError::Io);
        }
        *slot = None;
    }
    Ok(())
}

// Windows' own installer owns the drive's root. Naming this computer keeps the lookup local.
fn lookup_trusted_installer() -> Result<Vec<u8>, WindowsResourceError> {
    let mut computer = [0u16; 256];
    let mut chars = computer.len() as u32;
    if unsafe { GetComputerNameW(computer.as_mut_ptr(), &mut chars) } == 0
        || chars == 0
        || chars as usize >= computer.len()
    {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    let account: Vec<u16> = "NT SERVICE\\TrustedInstaller"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut sid_bytes = 0;
    let mut domain_chars = 0;
    let mut kind = 0;
    let first = unsafe {
        LookupAccountNameW(
            computer.as_ptr(),
            account.as_ptr(),
            null_mut(),
            &mut sid_bytes,
            null_mut(),
            &mut domain_chars,
            &mut kind,
        )
    };
    if first != 0
        || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER
        || !(8..=68).contains(&sid_bytes)
        || !(1..=256).contains(&domain_chars)
    {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    let mut sid = vec![0u32; (sid_bytes as usize).div_ceil(size_of::<u32>())];
    let mut domain = vec![0u16; domain_chars as usize];
    let mut actual_sid_bytes = sid_bytes;
    let mut actual_domain_chars = domain_chars;
    if unsafe {
        LookupAccountNameW(
            computer.as_ptr(),
            account.as_ptr(),
            sid.as_mut_ptr().cast(),
            &mut actual_sid_bytes,
            domain.as_mut_ptr(),
            &mut actual_domain_chars,
            &mut kind,
        )
    } == 0
        || actual_sid_bytes > sid_bytes
        || actual_domain_chars > domain_chars
    {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    let end = domain
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(domain.len());
    if String::from_utf16(&domain[..end]).ok().as_deref() != Some("NT SERVICE") {
        return Err(WindowsResourceError::UntrustedAncestor);
    }
    copy_sid(
        sid.as_mut_ptr().cast(),
        sid.as_ptr() as usize,
        actual_sid_bytes as usize,
    )
}

#[cfg(test)]
const _: fn() = || {
    fn require_send<T: Send>() {}
    require_send::<WindowsProfileResource>();
    require_send::<WindowsAcquireFailure>();
};

#[cfg(test)]
#[path = "windows_acl_tests.rs"]
mod acl_tests;

#[cfg(test)]
#[path = "windows_base_tests.rs"]
mod base_tests;
