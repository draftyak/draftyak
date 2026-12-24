//! Changes real access lists, but only on files that the test made.
#![cfg(all(test, target_os = "macos"))]

use super::macos_acl::{MacPermissionError, verify};
use super::owner::NativeProfileResourceError;
use super::unix::UnixProfileResource;
use std::ffi::{c_int, c_void};
use std::fs::{self, File, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const EXTENDED: c_int = 0x100;
const ALLOW: c_int = 1;
const DENY: c_int = 2;
const WRITE_DATA: c_int = 1 << 2;
const ACL_PROPERTY: c_int = 5;
static SEQUENCE: AtomicU64 = AtomicU64::new(0);

unsafe extern "C" {
    fn acl_init(count: c_int) -> *mut c_void;
    fn acl_free(value: *mut c_void) -> c_int;
    fn acl_create_entry(acl: *mut *mut c_void, entry: *mut *mut c_void) -> c_int;
    fn acl_set_tag_type(entry: *mut c_void, tag: c_int) -> c_int;
    fn acl_set_qualifier(entry: *mut c_void, qualifier: *const c_void) -> c_int;
    fn acl_get_permset(entry: *mut c_void, permissions: *mut *mut c_void) -> c_int;
    fn acl_clear_perms(permissions: *mut c_void) -> c_int;
    fn acl_add_perm(permissions: *mut c_void, permission: c_int) -> c_int;
    fn acl_set_permset(entry: *mut c_void, permissions: *mut c_void) -> c_int;
    fn acl_set_fd_np(fd: c_int, acl: *mut c_void, kind: c_int) -> c_int;
    fn acl_get_fd_np(fd: c_int, kind: c_int) -> *mut c_void;
    fn acl_get_entry(acl: *mut c_void, index: c_int, entry: *mut *mut c_void) -> c_int;
    fn acl_get_tag_type(entry: *mut c_void, tag: *mut c_int) -> c_int;
    fn filesec_init() -> *mut c_void;
    fn filesec_free(security: *mut c_void);
    fn filesec_set_property(security: *mut c_void, property: c_int, value: *const c_void) -> c_int;
    fn fchmodx_np(fd: c_int, security: *mut c_void) -> c_int;
    fn mbr_uid_to_uuid(uid: libc::uid_t, uuid: *mut u8) -> c_int;
}

fn must<T, E>(result: Result<T, E>, message: &'static str) -> T {
    match result {
        Ok(value) => value,
        Err(_) => panic!("{message}"),
    }
}

struct Acl(*mut c_void);

impl Acl {
    fn owned(pointer: *mut c_void) -> Self {
        assert!(
            !pointer.is_null() && pointer.addr() != 1,
            "real ACL allocation unavailable"
        );
        Self(pointer)
    }

    fn free(mut self) {
        let pointer = std::mem::replace(&mut self.0, null_mut());
        assert_eq!(
            unsafe { acl_free(pointer) },
            0,
            "ACL fixture free unavailable"
        );
    }
}

impl Drop for Acl {
    fn drop(&mut self) {
        if !self.0.is_null() {
            let pointer = std::mem::replace(&mut self.0, null_mut());
            if unsafe { acl_free(pointer) } != 0 && !std::thread::panicking() {
                panic!("ACL fixture cleanup unavailable");
            }
        }
    }
}

struct Security(*mut c_void);
impl Drop for Security {
    fn drop(&mut self) {
        unsafe { filesec_free(self.0) };
    }
}

fn remove_acl(file: &File) {
    let pointer = unsafe { filesec_init() };
    assert!(!pointer.is_null(), "fresh fixture security unavailable");
    let security = Security(pointer);
    // `_FILESEC_REMOVE_ACL` is the pointer value 1.
    assert_eq!(
        unsafe { filesec_set_property(security.0, ACL_PROPERTY, std::ptr::without_provenance(1)) },
        0,
        "ACL removal request unavailable"
    );
    assert_eq!(
        unsafe { fchmodx_np(file.as_raw_fd(), security.0) },
        0,
        "owned fixture ACL removal unavailable"
    );
}

fn current_uuid() -> libc::uuid_t {
    let mut uuid = [0u8; 16];
    let uid = unsafe { libc::geteuid() };
    assert_eq!(
        unsafe { mbr_uid_to_uuid(uid, uuid.as_mut_ptr()) },
        0,
        "actual effective-user UUID unavailable"
    );
    assert_eq!(unsafe { libc::geteuid() }, uid, "effective user changed");
    uuid
}

fn set_one_ace(file: &File, tag: c_int) {
    let uuid = current_uuid();
    let mut acl = Acl::owned(unsafe { acl_init(1) });
    let mut entry = null_mut();
    assert_eq!(
        unsafe { acl_create_entry(&mut acl.0, &mut entry) },
        0,
        "real fixture ACE creation unavailable"
    );
    assert!(!entry.is_null(), "real fixture ACE unavailable");
    assert_eq!(
        unsafe { acl_set_tag_type(entry, tag) },
        0,
        "fixture tag unavailable"
    );
    assert_eq!(
        unsafe { acl_set_qualifier(entry, uuid.as_ptr().cast()) },
        0,
        "actual fixture qualifier unavailable"
    );
    let mut permissions = null_mut();
    assert_eq!(
        unsafe { acl_get_permset(entry, &mut permissions) },
        0,
        "fixture permissions unavailable"
    );
    assert!(!permissions.is_null(), "real permission set unavailable");
    assert_eq!(
        unsafe { acl_clear_perms(permissions) },
        0,
        "fixture permissions not cleared"
    );
    assert_eq!(
        unsafe { acl_add_perm(permissions, WRITE_DATA) },
        0,
        "real fixture permission unavailable"
    );
    assert_eq!(
        unsafe { acl_set_permset(entry, permissions) },
        0,
        "fixture permission commit unavailable"
    );
    assert_eq!(
        unsafe { acl_set_fd_np(file.as_raw_fd(), acl.0, EXTENDED) },
        0,
        "actual owned-file ACL mutation unavailable"
    );
    acl.free();
    let actual = Acl::owned(unsafe { acl_get_fd_np(file.as_raw_fd(), EXTENDED) });
    let mut entry = null_mut();
    assert_eq!(
        unsafe { acl_get_entry(actual.0, 0, &mut entry) },
        0,
        "read back actual fixture ACE"
    );
    assert!(!entry.is_null(), "readback ACE unavailable");
    let mut observed = 0;
    assert_eq!(
        unsafe { acl_get_tag_type(entry, &mut observed) },
        0,
        "read back actual fixture tag"
    );
    assert_eq!(observed, tag, "native ACL mutation did not persist");
    actual.free();
}

struct TemporaryTree {
    root: PathBuf,
    base: PathBuf,
    name: String,
}

impl TemporaryTree {
    fn new() -> Self {
        let base = must(
            fs::canonicalize(must(std::env::current_dir(), "test base unavailable")),
            "canonical test base unavailable",
        );
        let nonce = must(
            SystemTime::now().duration_since(UNIX_EPOCH),
            "test clock unavailable",
        )
        .as_nanos();
        let name = format!(
            "DYTEST-mac-acl-{}-{nonce}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        let root = base.join(&name);
        must(
            fs::DirBuilder::new().mode(0o700).create(&root),
            "exclusive fixture root unavailable",
        );
        Self { root, base, name }
    }

    fn file(&self) -> File {
        let file = must(
            OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(self.root.join("owned-file")),
            "exclusive fixture file unavailable",
        );
        assert_private(&file, 0o600);
        file
    }

    fn cleanup(&self) -> std::io::Result<()> {
        let refusal = || std::io::Error::other("owned ACL fixture cleanup refused");
        let metadata = fs::symlink_metadata(&self.root)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(refusal());
        }
        let resolved = fs::canonicalize(&self.root)?;
        if !resolved.is_absolute()
            || resolved.parent() != Some(self.base.as_path())
            || resolved.file_name() != Some(std::ffi::OsStr::new(&self.name))
            || resolved != self.base.join(&self.name)
        {
            return Err(refusal());
        }
        fs::remove_dir_all(&resolved)?;
        match fs::symlink_metadata(&resolved) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(refusal()),
        }
    }
}

impl Drop for TemporaryTree {
    fn drop(&mut self) {
        if self.cleanup().is_err() && !std::thread::panicking() {
            panic!("owned ACL fixture cleanup refused");
        }
    }
}

fn assert_private(file: &File, mode: u32) {
    let metadata = must(file.metadata(), "owned fixture metadata unavailable");
    assert_eq!(
        metadata.uid(),
        unsafe { libc::geteuid() },
        "fixture owner mismatch"
    );
    assert_eq!(metadata.mode() & 0o7777, mode, "fixture mode mismatch");
}

#[test]
fn actual_acl_removal_is_accepted_without_changing_owner_or_mode() {
    let tree = TemporaryTree::new();
    let file = tree.file();
    set_one_ace(&file, ALLOW);
    remove_acl(&file);
    assert_private(&file, 0o600);
    assert_eq!(
        verify(&file),
        Ok(()),
        "actual NoACL fixture must be supported"
    );
}

#[test]
fn files_and_folders_that_never_had_a_list_are_accepted() {
    let tree = TemporaryTree::new();
    assert_eq!(verify(&tree.file()), Ok(()), "a new file has no list");
    for path in [tree.root.as_path(), Path::new("/")] {
        let folder = must(File::open(path), "fixture folder unavailable");
        assert_eq!(verify(&folder), Ok(()), "a folder without a list");
    }
}

#[test]
fn actual_deny_only_acl_is_accepted() {
    let tree = TemporaryTree::new();
    let file = tree.file();
    set_one_ace(&file, DENY);
    assert_private(&file, 0o600);
    assert_eq!(
        verify(&file),
        Ok(()),
        "real deny-only fixture must be supported"
    );
    remove_acl(&file);
}

#[test]
fn actual_allow_entry_refuses_and_real_removal_restores_permission() {
    let tree = TemporaryTree::new();
    let file = tree.file();
    remove_acl(&file);
    assert_eq!(verify(&file), Ok(()), "actual baseline fixture unavailable");
    set_one_ace(&file, ALLOW);
    assert_private(&file, 0o600);
    assert_eq!(verify(&file), Err(MacPermissionError::PermissionDenied));
    remove_acl(&file);
    assert_eq!(
        verify(&file),
        Ok(()),
        "actual restored NoACL fixture unavailable"
    );
}

#[test]
fn real_directory_allow_entry_permanently_retires_the_owned_resource() {
    let tree = TemporaryTree::new();
    let directory = must(File::open(&tree.root), "owned directory handle unavailable");
    remove_acl(&directory);
    assert_private(&directory, 0o700);
    let mut resource = match UnixProfileResource::acquire_directory(&tree.root) {
        Ok(resource) => resource,
        Err(mut failure) => {
            must(
                failure.dispose(),
                "partial fixture resource cleanup unavailable",
            );
            panic!("actual resource fixture unavailable");
        }
    };
    must(
        resource.revalidate(),
        "actual initial resource currentness unavailable",
    );
    set_one_ace(&directory, ALLOW);
    assert_eq!(
        resource.revalidate(),
        Err(NativeProfileResourceError::PermissionDenied)
    );
    remove_acl(&directory);
    assert_eq!(
        resource.revalidate(),
        Err(NativeProfileResourceError::Retired)
    );
    must(
        resource.dispose(),
        "actual retired resource disposal unavailable",
    );
}
