//! Changes real access lists, but only on folders that the test made.

use super::*;
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Security::Authorization::SetSecurityInfo;

static NEXT_NAMESPACE: AtomicU64 = AtomicU64::new(0);

struct TestResource {
    inner: WindowsProfileResource,
    cleanup_safe: Arc<AtomicBool>,
}

impl TestResource {
    fn dispose(&mut self) -> Result<(), WindowsResourceError> {
        let result = self.inner.dispose();
        if result.is_err() {
            self.cleanup_safe.store(false, Ordering::SeqCst);
        }
        result
    }
}

impl Drop for TestResource {
    fn drop(&mut self) {
        let _ = self.dispose();
    }
}

struct Fixture {
    namespace: PathBuf,
    canonical_base: PathBuf,
    unique_name: OsString,
    root: PathBuf,
    profile: PathBuf,
    cleanup_safe: Arc<AtomicBool>,
    cleaned: bool,
}

impl Fixture {
    fn new() -> Self {
        let base = crate::native_profile_admission::test_base::trusted_base();
        let canonical_base = fs::canonicalize(&base).expect("temporary base unavailable");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("fixture clock unavailable")
            .as_nanos();
        let unique_name = OsString::from(format!(
            "DYTEST-native-acl-{}-{stamp}-{}",
            std::process::id(),
            NEXT_NAMESPACE.fetch_add(1, Ordering::SeqCst)
        ));
        let namespace = base.join(&unique_name);
        fs::create_dir(&namespace).expect("exclusive temporary namespace unavailable");
        let root = namespace.join("private");
        let profile = root.join("profile");
        let fixture = Self {
            namespace,
            canonical_base,
            unique_name,
            root,
            profile,
            cleanup_safe: Arc::new(AtomicBool::new(true)),
            cleaned: false,
        };
        // Both folders get the same protected access list as the app's own.
        let mut parent = fixture.prepare(&fixture.root);
        parent
            .dispose()
            .expect("private parent native disposal failed");
        drop(parent);
        let mut profile = fixture.prepare(&fixture.profile);
        profile
            .dispose()
            .expect("private profile native disposal failed");
        drop(profile);
        fixture
    }

    fn wrap(&self, result: Result<WindowsProfileResource, WindowsAcquireFailure>) -> TestResource {
        match result {
            Ok(inner) => TestResource {
                inner,
                cleanup_safe: Arc::clone(&self.cleanup_safe),
            },
            Err(mut failure) => {
                let error = failure.error();
                if failure.dispose().is_err() {
                    self.cleanup_safe.store(false, Ordering::SeqCst);
                }
                panic!("genuine private fixture acquisition refused: {error:?}");
            }
        }
    }

    fn prepare(&self, path: &Path) -> TestResource {
        self.wrap(WindowsProfileResource::prepare_directory(path))
    }

    fn acquire(&self) -> TestResource {
        self.wrap(WindowsProfileResource::acquire_directory(&self.profile))
    }

    fn require_acl_refusal(&self) {
        match WindowsProfileResource::acquire_directory(&self.profile) {
            Err(mut failure) => {
                let error = failure.error();
                let disposed = failure.dispose();
                if disposed.is_err() {
                    self.cleanup_safe.store(false, Ordering::SeqCst);
                }
                assert!(disposed.is_ok(), "refused acquisition did not dispose");
                // `InUse` would only show the first owner's lock.
                assert!(
                    matches!(
                        error,
                        WindowsResourceError::PermissionDenied
                            | WindowsResourceError::UntrustedAncestor
                    ),
                    "wrong ACL refusal category"
                );
            }
            Ok(inner) => {
                let mut unexpected = TestResource {
                    inner,
                    cleanup_safe: Arc::clone(&self.cleanup_safe),
                };
                unexpected
                    .dispose()
                    .expect("unexpected acquisition disposal failed");
                panic!("unsafe ACL admitted a new resource");
            }
        }
    }

    fn cleanup(&mut self) -> Result<(), &'static str> {
        if self.cleaned {
            return Ok(());
        }
        if !self.cleanup_safe.load(Ordering::SeqCst) {
            return Err("native cleanup uncertain");
        }
        let metadata = fs::symlink_metadata(&self.namespace).map_err(|_| "namespace missing")?;
        if !ordinary_directory(&metadata) {
            return Err("namespace kind changed");
        }
        let resolved = fs::canonicalize(&self.namespace).map_err(|_| "namespace unresolved")?;
        if !resolved.is_absolute()
            || resolved.parent() != Some(self.canonical_base.as_path())
            || resolved.file_name() != Some(self.unique_name.as_os_str())
            || resolved != self.canonical_base.join(&self.unique_name)
        {
            return Err("namespace containment changed");
        }
        remove_known_lock(&self.profile, &resolved.join("private/profile"))?;
        remove_known_lock(&self.root, &resolved.join("private"))?;
        fs::remove_dir(&self.profile).map_err(|_| "profile not empty or removable")?;
        fs::remove_dir(&self.root).map_err(|_| "private parent not empty or removable")?;
        fs::remove_dir(&self.namespace).map_err(|_| "namespace not empty or removable")?;
        self.cleaned = true;
        Ok(())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.cleanup().is_err() && !std::thread::panicking() {
            panic!("owned ACL fixture cleanup refused");
        }
    }
}

fn ordinary_directory(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_dir()
        && !metadata.file_type().is_symlink()
        && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn remove_known_lock(directory: &Path, expected: &Path) -> Result<(), &'static str> {
    let metadata = fs::symlink_metadata(directory).map_err(|_| "fixture directory missing")?;
    if !ordinary_directory(&metadata)
        || fs::canonicalize(directory).ok().as_deref() != Some(expected)
    {
        return Err("fixture directory identity changed");
    }
    let lock = directory.join(LOCK_NAME);
    let metadata = fs::symlink_metadata(&lock).map_err(|_| "known fixture lock missing")?;
    if !metadata.file_type().is_file()
        || metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || fs::canonicalize(&lock).ok().as_deref() != Some(expected.join(LOCK_NAME).as_path())
    {
        return Err("known fixture lock kind changed");
    }
    fs::remove_file(lock).map_err(|_| "known fixture lock removal failed")
}

struct AclMutation {
    secondary: HandleSlot,
    identity: FileIdentity,
    original: Option<LocalAllocation>,
    replacement: Option<LocalAllocation>,
    restore_flags: u32,
    restore_needed: bool,
    finished: bool,
    close_uncertain: bool,
    cleanup_safe: Arc<AtomicBool>,
}

impl AclMutation {
    fn capture(
        resource: &WindowsProfileResource,
        index: usize,
        cleanup_safe: &Arc<AtomicBool>,
    ) -> Self {
        let anchor = &resource.anchors[index];
        let parent = if index == 0 {
            null_mut()
        } else {
            resource.anchors[index - 1]
                .handle
                .raw()
                .expect("original parent unavailable")
        };
        let name = &anchor.name;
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
            SecurityDescriptor: null(),
            SecurityQualityOfService: null(),
        };
        let mut raw = null_mut();
        let mut io: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
        let status = unsafe {
            NtCreateFile(
                &mut raw,
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                &attributes,
                &mut io,
                null(),
                FILE_ATTRIBUTE_NORMAL,
                FILE_SHARE_READ,
                FILE_OPEN,
                FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
                null(),
                0,
            )
        };
        if status != 0 || raw.is_null() {
            cleanup_safe.store(false, Ordering::SeqCst);
            panic!("secondary native security handle unavailable");
        }
        let mut edit = Self {
            secondary: unsafe { HandleSlot::acquired(raw) },
            identity: anchor.identity,
            original: None,
            replacement: None,
            restore_flags: 0,
            restore_needed: false,
            finished: false,
            close_uncertain: false,
            cleanup_safe: Arc::clone(cleanup_safe),
        };
        edit.capture_original()
            .expect("original native DACL unavailable");
        edit
    }

    fn prove_target(&self) -> Result<(), WindowsResourceError> {
        if file_identity(self.secondary.raw()?, Kind::Directory)? != self.identity {
            return Err(WindowsResourceError::Changed);
        }
        Ok(())
    }

    fn capture_original(&mut self) -> Result<(), WindowsResourceError> {
        self.prove_target()?;
        let mut descriptor = null_mut();
        if unsafe {
            GetSecurityInfo(
                self.secondary.raw()?,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
                &mut descriptor,
            )
        } != 0
            || descriptor.is_null()
        {
            return Err(WindowsResourceError::Io);
        }
        self.original = Some(LocalAllocation(descriptor));
        descriptor_acl(descriptor)?;
        let mut control = 0;
        let mut revision = 0;
        if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
            return Err(WindowsResourceError::Io);
        }
        self.restore_flags = DACL_SECURITY_INFORMATION
            | if control & SE_DACL_PROTECTED != 0 {
                PROTECTED_DACL_SECURITY_INFORMATION
            } else {
                UNPROTECTED_DACL_SECURITY_INFORMATION
            };
        Ok(())
    }

    fn apply(&mut self, sddl: &str) -> Result<(), WindowsResourceError> {
        if self.finished || self.restore_needed || self.replacement.is_some() {
            return Err(WindowsResourceError::Retired);
        }
        self.prove_target()?;
        let text: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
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
            return Err(WindowsResourceError::Io);
        }
        self.replacement = Some(LocalAllocation(descriptor));
        if bytes == 0 || bytes as usize > MAX_SECURITY_BYTES {
            return Err(WindowsResourceError::Io);
        }
        let acl = descriptor_acl(descriptor)?;
        self.prove_target()?;
        // Before the change, because a failed call may still have changed something.
        self.restore_needed = true;
        if unsafe {
            SetSecurityInfo(
                self.secondary.raw()?,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                acl,
                null_mut(),
            )
        } != 0
        {
            return Err(WindowsResourceError::Io);
        }
        Ok(())
    }

    fn restore(&mut self) -> Result<(), WindowsResourceError> {
        if self.close_uncertain {
            return Err(WindowsResourceError::CloseUncertain);
        }
        if self.restore_needed {
            self.prove_target()?;
            let descriptor = self.original.as_ref().ok_or(WindowsResourceError::Io)?.0;
            let acl = descriptor_acl(descriptor)?;
            if unsafe {
                SetSecurityInfo(
                    self.secondary.raw()?,
                    SE_FILE_OBJECT,
                    self.restore_flags,
                    null_mut(),
                    null_mut(),
                    acl,
                    null_mut(),
                )
            } != 0
            {
                return Err(WindowsResourceError::Io);
            }
            self.restore_needed = false;
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), WindowsResourceError> {
        if self.finished {
            return Ok(());
        }
        self.restore()?;
        free_allocation(&mut self.replacement)?;
        free_allocation(&mut self.original)?;
        if self.secondary.close_once().is_err() {
            self.close_uncertain = true;
            return Err(WindowsResourceError::CloseUncertain);
        }
        self.finished = true;
        Ok(())
    }
}

impl Drop for AclMutation {
    fn drop(&mut self) {
        if self.finish().is_err() {
            self.cleanup_safe.store(false, Ordering::SeqCst);
        }
    }
}

fn descriptor_acl(descriptor: PSECURITY_DESCRIPTOR) -> Result<*mut ACL, WindowsResourceError> {
    if descriptor.is_null() || unsafe { IsValidSecurityDescriptor(descriptor) } == 0 {
        return Err(WindowsResourceError::Io);
    }
    let mut present = 0;
    let mut defaulted = 0;
    let mut acl = null_mut();
    if unsafe { GetSecurityDescriptorDacl(descriptor, &mut present, &mut acl, &mut defaulted) } == 0
        || present == 0
        || acl.is_null()
        || unsafe { IsValidAcl(acl) } == 0
    {
        return Err(WindowsResourceError::Io);
    }
    Ok(acl)
}

fn exercise_acl_drift(parent: bool, sddl: &str) {
    let mut fixture = Fixture::new();
    let mut owner = fixture.acquire();
    owner
        .inner
        .revalidate()
        .expect("genuine initial resource invalid");
    let index = owner
        .inner
        .anchors
        .len()
        .checked_sub(if parent { 2 } else { 1 })
        .expect("owned temporary anchor unavailable");
    assert!(!parent || fixture.profile.parent() == Some(fixture.root.as_path()));
    let mut edit = AclMutation::capture(&owner.inner, index, &fixture.cleanup_safe);
    edit.apply(sddl)
        .expect("real temporary ACL mutation failed");
    let error = owner
        .inner
        .revalidate()
        .expect_err("ACL drift kept the owner live");
    assert!(matches!(
        error,
        WindowsResourceError::PermissionDenied
            | WindowsResourceError::UntrustedAncestor
            | WindowsResourceError::Changed
    ));
    assert!(matches!(
        owner.inner.revalidate(),
        Err(WindowsResourceError::Retired)
    ));
    fixture.require_acl_refusal();
    edit.restore()
        .expect("original actual DACL restoration failed");
    assert!(
        matches!(owner.inner.revalidate(), Err(WindowsResourceError::Retired)),
        "restoring the ACL revived a fenced owner"
    );
    edit.finish()
        .expect("security mutation handle/allocation disposal failed");
    drop(edit);
    owner
        .dispose()
        .expect("fenced original resource disposal failed");
    drop(owner);
    let mut fresh = fixture.acquire();
    fresh
        .inner
        .revalidate()
        .expect("restored ACL did not admit a fresh resource");
    fresh.dispose().expect("fresh resource disposal failed");
    drop(fresh);
    fixture
        .cleanup()
        .expect("owned ACL fixture cleanup refused");
}

#[test]
fn everyone_write_on_profile_refuses_fences_and_only_reacquires_after_restoration() {
    exercise_acl_drift(false, "D:P(A;;FRFXFW;;;WD)");
}

#[test]
fn everyone_acl_control_on_ancestor_refuses_fences_and_only_reacquires_after_restoration() {
    exercise_acl_drift(true, "D:P(A;;FRFXWD;;;WD)");
}
