#![cfg(all(test, any(target_os = "linux", target_os = "macos")))]

use super::*;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt, symlink};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT: AtomicU64 = AtomicU64::new(0);
const TEST_LOCK: &str = "native-profile.lock";

struct RetainedResource {
    inner: UnixProfileResource,
    cleanup_safe: Arc<AtomicBool>,
}

impl RetainedResource {
    fn dispose(&mut self) -> Result<(), ResourceError> {
        let result = self.inner.dispose();
        if result.is_err() {
            self.cleanup_safe.store(false, Ordering::SeqCst);
        }
        result
    }
}

impl Drop for RetainedResource {
    fn drop(&mut self) {
        let _ = self.dispose();
    }
}

struct TemporaryTree {
    root: PathBuf,
    base: PathBuf,
    name: String,
    cleanup_safe: Arc<AtomicBool>,
}

impl TemporaryTree {
    fn new() -> Self {
        let base = fs::canonicalize(
            std::env::current_dir().expect("scoped working directory unavailable"),
        )
        .expect("canonical scoped directory unavailable");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("fixture clock unavailable")
            .as_nanos();
        let name = format!(
            "DYTEST-unix-base-{}-{stamp}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        );
        let root = base.join(&name);
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .expect("exclusive owned fixture unavailable");
        Self {
            root,
            base,
            name,
            cleanup_safe: Arc::new(AtomicBool::new(true)),
        }
    }

    fn wrap(&self, result: Result<UnixProfileResource, UnixAcquireFailure>) -> RetainedResource {
        match result {
            Ok(inner) => RetainedResource {
                inner,
                cleanup_safe: Arc::clone(&self.cleanup_safe),
            },
            Err(mut failure) => {
                let error = failure.error();
                if failure.dispose().is_err() {
                    self.cleanup_safe.store(false, Ordering::SeqCst);
                }
                panic!("genuine physical fixture unavailable: {error:?}");
            }
        }
    }

    fn prove_fixture(&self) {
        let mut resource = self.wrap(UnixProfileResource::acquire_directory(&self.root));
        resource
            .inner
            .revalidate()
            .expect("actual owned fixture invalid");
        resource.dispose().expect("actual fixture disposal failed");
        drop(resource);
        // The app never removes its lock file. Here it goes, so that the folder is empty again.
        let resolved = fs::canonicalize(&self.root).expect("resolve owned fixture");
        assert_eq!(resolved, self.base.join(&self.name));
        let lock = self.root.join(TEST_LOCK);
        let metadata = fs::symlink_metadata(&lock).expect("inspect disposed fixture lock");
        assert!(metadata.is_file() && !metadata.file_type().is_symlink());
        assert_eq!(metadata.uid(), geteuid().as_raw());
        assert_eq!(metadata.mode() & 0o7777, 0o600);
        assert_eq!(metadata.nlink(), 1);
        assert_eq!(metadata.len(), 0);
        assert_eq!(
            fs::canonicalize(&lock).expect("resolve disposed fixture lock"),
            resolved.join(TEST_LOCK)
        );
        fs::remove_file(&lock).expect("remove only known fully disposed fixture lock");
    }

    fn native(&self, path: &Path) -> RetainedResource {
        self.wrap(UnixProfileResource::acquire_path(
            path,
            Preparation::NativeLocation,
        ))
    }

    fn refuse_native(&self, path: &Path, expected: ResourceError) {
        match UnixProfileResource::acquire_path(path, Preparation::NativeLocation) {
            Err(mut failure) => {
                let error = failure.error();
                let disposed = failure.dispose();
                if disposed.is_err() {
                    self.cleanup_safe.store(false, Ordering::SeqCst);
                }
                assert!(disposed.is_ok(), "partial physical failure did not dispose");
                assert_eq!(error, expected, "unexpected physical refusal category");
            }
            Ok(inner) => {
                let mut unexpected = RetainedResource {
                    inner,
                    cleanup_safe: Arc::clone(&self.cleanup_safe),
                };
                unexpected
                    .dispose()
                    .expect("dispose unexpected physical resource");
                panic!("invalid native-base fixture acquired");
            }
        }
    }

    fn cleanup(&self) -> std::io::Result<()> {
        let refusal = || std::io::Error::other("owned native-base cleanup refused");
        if !self.cleanup_safe.load(Ordering::SeqCst) {
            return Err(refusal());
        }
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
            panic!("owned native-base cleanup refused");
        }
    }
}

fn assert_actual_private_directory(path: &Path) {
    let metadata = fs::symlink_metadata(path).expect("actual created directory unavailable");
    assert!(metadata.is_dir() && !metadata.file_type().is_symlink());
    assert_eq!(metadata.uid(), geteuid().as_raw());
    assert_eq!(metadata.mode() & 0o7777, 0o700);
}

#[test]
fn native_mode_prepares_missing_private_bases_and_locks_only_the_final_leaf() {
    let tree = TemporaryTree::new();
    tree.prove_fixture();
    let base = tree.root.join("new-base");
    let nested = base.join("nested-base");
    let leaf = nested.join("profile");
    let mut resource = tree.native(&leaf);
    for path in [&base, &nested, &leaf] {
        assert_actual_private_directory(path);
    }
    assert!(!tree.root.join(TEST_LOCK).exists());
    assert!(!base.join(TEST_LOCK).exists());
    assert!(!nested.join(TEST_LOCK).exists());
    assert!(leaf.join(TEST_LOCK).is_file());
    assert!(!leaf.join("hub.lock").exists());
    assert!(!leaf.join("run").exists());
    resource
        .inner
        .revalidate()
        .expect("actual prepared native resource invalid");
    resource
        .dispose()
        .expect("prepared native resource disposal failed");
    let mut fresh = tree.wrap(UnixProfileResource::acquire_directory(&leaf));
    fresh
        .inner
        .revalidate()
        .expect("created leaf did not admit a fresh physical resource");
    fresh
        .dispose()
        .expect("fresh physical resource disposal failed");
}

#[test]
fn full_remaining_policy_refuses_before_the_first_missing_base_is_created() {
    let tree = TemporaryTree::new();
    tree.prove_fixture();
    let missing = tree.root.join("must-stay-absent");
    let target = missing.join("OneDrive").join("profile");
    tree.refuse_native(&target, ResourceError::SyncedPath);
    assert!(matches!(fs::symlink_metadata(&missing), Err(error)
        if error.kind() == std::io::ErrorKind::NotFound));
    assert_eq!(
        fs::read_dir(&tree.root)
            .expect("inspect unchanged owned root")
            .count(),
        0
    );
}

#[test]
fn preexisting_wrong_kinds_or_shared_write_are_not_followed_or_repaired() {
    let tree = TemporaryTree::new();
    tree.prove_fixture();
    let file = tree.root.join("ordinary-file");
    fs::write(&file, b"DYTEST retained bytes").expect("write owned ordinary fixture");
    tree.refuse_native(&file.join("new-base/profile"), ResourceError::Io);
    assert_eq!(
        fs::read(&file).expect("read preserved ordinary fixture"),
        b"DYTEST retained bytes"
    );
    let target = tree.root.join("link-target");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&target)
        .expect("create owned link target");
    let link = tree.root.join("existing-link");
    symlink(&target, &link).expect("create owned real symlink");
    tree.refuse_native(&link.join("new-base/profile"), ResourceError::Io);
    assert!(
        fs::symlink_metadata(&link)
            .expect("inspect unchanged link")
            .file_type()
            .is_symlink()
    );
    assert_eq!(
        fs::read_dir(&target)
            .expect("inspect untouched link target")
            .count(),
        0
    );
    let shared = tree.root.join("shared-write");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&shared)
        .expect("create owned mode fixture");
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o770))
        .expect("change only owned temporary ancestor mode");
    tree.refuse_native(
        &shared.join("new-base/profile"),
        ResourceError::UntrustedAncestor,
    );
    assert_eq!(
        fs::symlink_metadata(&shared)
            .expect("inspect unchanged unsafe mode")
            .mode()
            & 0o7777,
        0o770
    );
    assert_eq!(
        fs::read_dir(&shared)
            .expect("inspect untouched shared component")
            .count(),
        0
    );
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o700))
        .expect("restore only owned temporary ancestor mode");
}
