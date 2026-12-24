#![cfg(any(target_os = "linux", target_os = "macos", windows))]

use super::owner::NativeProfileResourceError as ResourceError;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use super::unix::UnixProfileResource as Resource;
#[cfg(windows)]
use super::windows::WindowsProfileResource as Resource;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static SEQUENCE: AtomicU64 = AtomicU64::new(0);
const LOCK_NAME: &str = "native-profile.lock";

// The app moves owners and refusals between threads.
const _: fn() = || {
    fn require_send<T: Send>() {}
    require_send::<super::owner::NativeProfileOwner>();
    require_send::<super::owner::NativeProfileAcquireFailure>();
    require_send::<Resource>();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    require_send::<super::unix::UnixAcquireFailure>();
    #[cfg(windows)]
    require_send::<super::windows::WindowsAcquireFailure>();
};

struct TemporaryTree {
    root: PathBuf,
    canonical_base: PathBuf,
    name: String,
}

impl TemporaryTree {
    fn new() -> Self {
        let base = super::test_base::trusted_base();
        let canonical_base = fs::canonicalize(&base).expect("resolve owned temporary base");
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("test clock precedes epoch")
            .as_nanos();
        let name = format!(
            "DYTEST-native-profile-resource-{}-{nonce}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        let root = base.join(&name);
        create_fixture_directory(&root, &canonical_base, std::ffi::OsStr::new(&name));
        Self {
            root,
            canonical_base,
            name,
        }
    }

    fn directory(&self, name: &str) -> PathBuf {
        let value = self.root.join(name);
        let parent = fs::canonicalize(&self.root).expect("resolve owned fixture parent");
        assert_eq!(parent, self.canonical_base.join(&self.name));
        create_fixture_directory(&value, &parent, std::ffi::OsStr::new(name));
        value
    }

    fn cleanup(&self) -> std::io::Result<()> {
        let refusal = || std::io::Error::other("owned resource test cleanup refused");
        let metadata = fs::symlink_metadata(&self.root)?;
        let ordinary = metadata.is_dir() && !metadata.file_type().is_symlink();
        #[cfg(windows)]
        let ordinary = {
            use std::os::windows::fs::MetadataExt;
            ordinary && metadata.file_attributes() & 0x400 == 0
        };
        if !ordinary {
            return Err(refusal());
        }
        let resolved = fs::canonicalize(&self.root)?;
        if !resolved.is_absolute()
            || resolved.parent() != Some(self.canonical_base.as_path())
            || resolved.file_name() != Some(std::ffi::OsStr::new(&self.name))
            || resolved != self.canonical_base.join(&self.name)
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
        if self.cleanup().is_err() {
            if std::thread::panicking() {
                eprintln!("DYTEST resource cleanup refused");
            } else {
                panic!("owned resource cleanup refused");
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn make_private(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .expect("set mode of newly owned test directory");
}

fn create_fixture_directory(path: &Path, canonical_parent: &Path, name: &std::ffi::OsStr) {
    assert!(matches!(fs::symlink_metadata(path), Err(error)
        if error.kind() == std::io::ErrorKind::NotFound));
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        fs::create_dir(path).expect("create exclusive owned fixture directory");
        make_private(path);
    }
    #[cfg(windows)]
    {
        // Gives the folder the same protected access list as the app's own.
        let mut prepared = match Resource::prepare_directory(path) {
            Ok(resource) => resource,
            Err(mut failure) => {
                let error = failure.error();
                failure
                    .dispose()
                    .expect("join actual fixture preparation failure");
                panic!("owned private fixture preparation failed: {error:?}");
            }
        };
        prepared
            .dispose()
            .expect("physically dispose the prepared fixture resource");
    }
    let metadata = fs::symlink_metadata(path).expect("inspect the owned fixture directory");
    assert!(metadata.is_dir() && !metadata.file_type().is_symlink());
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        assert_eq!(metadata.file_attributes() & 0x400, 0);
    }
    let resolved = fs::canonicalize(path).expect("resolve the actual owned fixture");
    assert!(resolved.is_absolute());
    assert_eq!(resolved.parent(), Some(canonical_parent));
    assert_eq!(resolved.file_name(), Some(name));
    assert_eq!(resolved, canonical_parent.join(name));
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // The app never removes its lock file. Here it goes, so that a test can notice whether
        // a refused start made one.
        let lock = path.join(LOCK_NAME);
        let metadata = fs::symlink_metadata(&lock).expect("inspect disposed fixture lock");
        assert!(metadata.is_file() && !metadata.file_type().is_symlink());
        assert_eq!(metadata.file_attributes() & 0x400, 0);
        assert_eq!(metadata.len(), 0);
        let resolved_lock = fs::canonicalize(&lock).expect("resolve disposed fixture lock");
        assert_eq!(resolved_lock.parent(), Some(resolved.as_path()));
        assert_eq!(
            resolved_lock.file_name(),
            Some(std::ffi::OsStr::new(LOCK_NAME))
        );
        assert_eq!(resolved_lock, resolved.join(LOCK_NAME));
        fs::remove_file(&lock).expect("remove only the fully disposed owned fixture lock");
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn acquire(path: &Path) -> Resource {
    match Resource::acquire_directory(path) {
        Ok(resource) => resource,
        Err(mut failure) => {
            let error = failure.error();
            let cleaned = failure.dispose();
            assert!(
                cleaned.is_ok(),
                "retain unexpected failure until cleanup succeeds"
            );
            panic!("qualified owned fixture unavailable: {error:?}");
        }
    }
}

macro_rules! refusal {
    ($result:expr) => {{
        match $result {
            Err(mut failure) => {
                let error = failure.error();
                failure
                    .dispose()
                    .expect("join actual partial acquisition cleanup");
                error
            }
            Ok(mut unexpected) => {
                unexpected.retire();
                unexpected
                    .dispose()
                    .expect("dispose unexpected actual resource");
                panic!("invalid resource unexpectedly acquired");
            }
        }
    }};
    ($result:expr, $expected:pat) => {{
        let error = refusal!($result);
        assert!(
            matches!(error, $expected),
            "unexpected fixed resource refusal"
        );
    }};
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn prove_fixture(tree: &TemporaryTree) {
    let mut actual = acquire(&tree.root);
    actual
        .revalidate()
        .expect("revalidate actual fixture resource");
    actual.dispose().expect("dispose actual fixture resource");
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn real_lock_contention_and_failure_cleanup_preserve_the_first_resource() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut first = acquire(&profile);
    first.revalidate().expect("current original resource");
    assert!(profile.join(LOCK_NAME).is_file());
    assert!(!profile.join("hub.lock").exists());
    assert!(!profile.join("run").exists());
    refusal!(Resource::acquire_directory(&profile), ResourceError::InUse);
    first
        .revalidate()
        .expect("failed second acquire must not unlock the first");
    refusal!(Resource::acquire_directory(&profile), ResourceError::InUse);
    first.dispose().expect("join first real unlock and close");
    let mut next = acquire(&profile);
    next.revalidate()
        .expect("new resource after physical disposal");
    next.dispose().expect("dispose next real resource");
    assert!(
        profile.join(LOCK_NAME).is_file(),
        "the backend never unlinks its namespace"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn retirement_fences_use_but_preserves_lock_custody_until_idempotent_disposal() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut resource = acquire(&profile);
    resource.retire();
    resource.retire();
    assert!(matches!(resource.revalidate(), Err(ResourceError::Retired)));
    refusal!(Resource::acquire_directory(&profile), ResourceError::InUse);
    resource.dispose().expect("dispose retired resource");
    resource
        .dispose()
        .expect("successful disposal is idempotent");
    assert!(matches!(resource.revalidate(), Err(ResourceError::Retired)));
    let mut next = acquire(&profile);
    next.dispose().expect("reacquire only after real disposal");
}

#[test]
fn files_can_still_be_replaced_inside_and_around_a_held_profile() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut resource = acquire(&profile);
    for directory in [&tree.root, &profile] {
        let draft = directory.join("draft");
        fs::write(&draft, b"DYTEST new").expect("create a file in a held directory");
        fs::rename(&draft, directory.join("final")).expect("rename within a held directory");
        fs::write(&draft, b"DYTEST newer").expect("create a second file");
        fs::rename(&draft, directory.join("final")).expect("replace within a held directory");
    }
    resource.revalidate().expect("the profile is still held");
    #[cfg(windows)]
    for (from, to) in [(&profile, "moved"), (&tree.root, "../DYTEST-moved")] {
        assert!(
            fs::rename(from, tree.root.join(to)).is_err(),
            "a held directory was renamed"
        );
    }
    resource.dispose().expect("dispose the held profile");
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn existing_only_acquisition_does_not_create_a_missing_directory() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let missing = tree.root.join("missing-profile");
    refusal!(Resource::acquire_directory(&missing), ResourceError::Io);
    assert!(
        matches!(fs::symlink_metadata(&missing), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    );
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn regular_final_or_ancestor_files_never_become_directory_resources() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let file = tree.root.join("ordinary-file");
    fs::write(&file, b"DYTEST unchanged bytes").expect("write owned fixture file");
    let _ = refusal!(Resource::acquire_directory(&file));
    let _ = refusal!(Resource::acquire_directory(&file.join("profile")));
    assert_eq!(
        fs::read(file).expect("read unchanged owned bytes"),
        b"DYTEST unchanged bytes"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn known_synced_marker_refuses_before_creating_the_native_lock() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let ordinary = tree.directory("ordinary-marker-fixture");
    let ordinary_profile = ordinary.join("profile");
    let ordinary_canonical = fs::canonicalize(&ordinary).expect("resolve private marker source");
    create_fixture_directory(
        &ordinary_profile,
        &ordinary_canonical,
        std::ffi::OsStr::new("profile"),
    );
    let marker = tree.root.join("OneDrive");
    let root = fs::canonicalize(&tree.root).expect("resolve owned rename boundary");
    assert_eq!(root, tree.canonical_base.join(&tree.name));
    assert_eq!(ordinary_canonical, root.join("ordinary-marker-fixture"));
    assert_eq!(
        fs::canonicalize(marker.parent().expect("marker has owned parent"))
            .expect("resolve marker destination parent"),
        root
    );
    assert_eq!(marker.file_name(), Some(std::ffi::OsStr::new("OneDrive")));
    assert!(matches!(fs::symlink_metadata(&marker), Err(error)
        if error.kind() == std::io::ErrorKind::NotFound));
    fs::rename(&ordinary, &marker).expect("rename only the closed private owned marker fixture");
    let profile = marker.join("profile");
    refusal!(
        Resource::acquire_directory(&profile),
        ResourceError::SyncedPath
    );
    assert!(!profile.join(LOCK_NAME).exists());
    assert!(!profile.join("hub.lock").exists());
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let missing = marker.join("must-not-be-created");
        refusal!(
            Resource::prepare_directory(&missing),
            ResourceError::SyncedPath
        );
        assert!(
            !missing.exists(),
            "the production policy check precedes mkdirat"
        );
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn a_directory_at_the_native_lock_name_is_not_replaced_or_accepted() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    fs::create_dir(profile.join(LOCK_NAME)).expect("create owned wrong-kind lock name");
    let _ = refusal!(Resource::acquire_directory(&profile));
    assert!(profile.join(LOCK_NAME).is_dir());
    assert_eq!(
        fs::read_dir(profile.join(LOCK_NAME))
            .expect("inspect owned wrong kind")
            .count(),
        0
    );
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn a_hardlinked_lock_refuses_and_restoring_the_owned_name_allows_reacquisition() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut resource = acquire(&profile);
    resource
        .dispose()
        .expect("close original before owned hardlink attack");
    let alias = tree.root.join("lock-alias");
    fs::hard_link(profile.join(LOCK_NAME), &alias)
        .expect("native test filesystem must support real hardlinks");
    refusal!(
        Resource::acquire_directory(&profile),
        ResourceError::PermissionDenied
    );
    fs::remove_file(alias).expect("remove only the owned extra link");
    let mut next = acquire(&profile);
    next.dispose()
        .expect("actual resource after restoring single-link namespace");
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[test]
fn unrelated_profile_data_writes_do_not_invalidate_the_held_directory_identity() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut resource = acquire(&profile);
    fs::write(profile.join("ordinary-data"), b"DYTEST application data")
        .expect("write owned ordinary data while resource is held");
    resource
        .revalidate()
        .expect("ordinary contents are not pathname replacement");
    resource
        .dispose()
        .expect("dispose resource after real data change");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_final_leaf_preparation_creates_only_that_private_leaf() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let missing = tree.root.join("new-profile");
    let mut resource = match Resource::prepare_directory(&missing) {
        Ok(resource) => resource,
        Err(mut failure) => {
            let error = failure.error();
            failure
                .dispose()
                .expect("dispose actual preparation failure");
            panic!("owned leaf preparation failed: {error:?}");
        }
    };
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        fs::metadata(&missing)
            .expect("read actual created leaf")
            .permissions()
            .mode()
            & 0o7777,
        0o700
    );
    resource.revalidate().expect("actual prepared resource");
    resource
        .dispose()
        .expect("dispose prepared actual resource");
    let absent_parent = tree.root.join("absent-parent");
    let _ = refusal!(Resource::prepare_directory(&absent_parent.join("profile")));
    assert!(
        !absent_parent.exists(),
        "no recursive fallback creates intermediates"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_unsafe_existing_modes_are_refused_without_chmod_repair() {
    use std::os::unix::fs::PermissionsExt;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    fs::set_permissions(&profile, fs::Permissions::from_mode(0o750))
        .expect("change only owned test leaf mode");
    refusal!(
        Resource::prepare_directory(&profile),
        ResourceError::PermissionDenied
    );
    assert_eq!(
        fs::metadata(&profile)
            .expect("read unchanged mode")
            .permissions()
            .mode()
            & 0o7777,
        0o750
    );
    fs::set_permissions(&profile, fs::Permissions::from_mode(0o700))
        .expect("restore owned leaf mode");
    let mut resource = acquire(&profile);
    resource
        .dispose()
        .expect("dispose actual restored resource");

    let ordinary = tree.root.join("existing-file");
    fs::write(&ordinary, b"DYTEST existing kind").expect("write only an owned existing file");
    refusal!(Resource::prepare_directory(&ordinary), ResourceError::Io);
    assert_eq!(
        fs::read(&ordinary).expect("read unchanged existing file"),
        b"DYTEST existing kind"
    );

    let target = tree.directory("existing-symlink-target");
    let link = tree.root.join("existing-leaf-link");
    std::os::unix::fs::symlink(&target, &link).expect("create actual owned existing leaf link");
    refusal!(Resource::prepare_directory(&link), ResourceError::Io);
    assert!(
        fs::symlink_metadata(&link)
            .expect("inspect unchanged link")
            .file_type()
            .is_symlink()
    );
    assert!(target.is_dir());
    assert!(
        !target.join(LOCK_NAME).exists(),
        "EEXIST never authorizes following the leaf link"
    );
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_writable_owned_ancestor_refuses_even_when_the_leaf_is_private() {
    use std::os::unix::fs::PermissionsExt;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let ancestor = tree.directory("ancestor");
    let profile = ancestor.join("profile");
    fs::create_dir(&profile).expect("create owned profile");
    make_private(&profile);
    fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o770))
        .expect("make owned ancestor group-writable");
    refusal!(
        Resource::acquire_directory(&profile),
        ResourceError::UntrustedAncestor
    );
    fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o700))
        .expect("restore owned ancestor");
    let mut resource = acquire(&profile);
    resource.dispose().expect("dispose restored real resource");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_final_and_ancestor_symlinks_refuse_without_touching_the_target() {
    use std::os::unix::fs::symlink;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let target = tree.directory("target");
    let profile = target.join("profile");
    fs::create_dir(&profile).expect("create owned target profile");
    make_private(&profile);
    fs::write(profile.join("sentinel"), b"DYTEST link target").expect("write owned sentinel");
    let final_link = tree.root.join("final-link");
    let ancestor_link = tree.root.join("ancestor-link");
    symlink(&profile, &final_link).expect("create real owned final symlink");
    symlink(&target, &ancestor_link).expect("create real owned ancestor symlink");
    refusal!(Resource::acquire_directory(&final_link), ResourceError::Io);
    refusal!(
        Resource::acquire_directory(&ancestor_link.join("profile")),
        ResourceError::Io
    );
    assert_eq!(
        fs::read(profile.join("sentinel")).expect("read unchanged target"),
        b"DYTEST link target"
    );
    assert!(!profile.join(LOCK_NAME).exists());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_lock_permission_and_content_changes_are_never_repaired_or_truncated() {
    use std::os::unix::fs::PermissionsExt;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut resource = acquire(&profile);
    resource
        .dispose()
        .expect("dispose before owned lock mutation");
    let lock = profile.join(LOCK_NAME);
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o640)).expect("change owned lock mode");
    refusal!(
        Resource::acquire_directory(&profile),
        ResourceError::PermissionDenied
    );
    assert_eq!(
        fs::metadata(&lock)
            .expect("read actual lock mode")
            .permissions()
            .mode()
            & 0o7777,
        0o640
    );
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o600)).expect("restore owned lock mode");
    fs::write(&lock, b"DYTEST must not be truncated")
        .expect("write owned unexpected lock contents");
    refusal!(
        Resource::acquire_directory(&profile),
        ResourceError::PermissionDenied
    );
    assert_eq!(
        fs::read(&lock).expect("read unmodified lock contents"),
        b"DYTEST must not be truncated"
    );
    fs::write(&lock, []).expect("restore empty owned lock");
    let mut restored = acquire(&profile);
    restored
        .dispose()
        .expect("dispose restored actual resource");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_path_replacement_fences_and_restoring_it_does_not_revive_the_resource() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let moved = tree.root.join("original-profile");
    let mut resource = acquire(&profile);
    fs::rename(&profile, &moved).expect("rename only owned POSIX test directory");
    fs::create_dir(&profile).expect("create real replacement inode");
    make_private(&profile);
    assert!(matches!(resource.revalidate(), Err(ResourceError::Changed)));
    fs::remove_dir(&profile).expect("remove only empty owned replacement");
    fs::rename(&moved, &profile).expect("restore original owned name");
    assert!(matches!(resource.revalidate(), Err(ResourceError::Retired)));
    resource
        .dispose()
        .expect("close original resources after restoration");
    let mut next = acquire(&profile);
    next.dispose()
        .expect("dispose genuinely reacquired resource");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_permission_change_fences_use_even_after_the_mode_is_restored() {
    use std::os::unix::fs::PermissionsExt;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let mut resource = acquire(&profile);
    fs::set_permissions(&profile, fs::Permissions::from_mode(0o750))
        .expect("change owned active leaf mode");
    assert!(matches!(
        resource.revalidate(),
        Err(ResourceError::PermissionDenied)
    ));
    fs::set_permissions(&profile, fs::Permissions::from_mode(0o700))
        .expect("restore owned leaf mode");
    assert!(matches!(resource.revalidate(), Err(ResourceError::Retired)));
    resource.dispose().expect("dispose fenced actual resource");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn linux_lock_name_replacement_is_detected_and_restoration_cannot_revive_use() {
    use std::fs::OpenOptions;
    use std::os::unix::fs::OpenOptionsExt;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let lock = profile.join(LOCK_NAME);
    let original = profile.join("original-native-lock");
    let mut resource = acquire(&profile);
    fs::rename(&lock, &original).expect("rename only the owned lock pathname");
    let replacement = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&lock)
        .expect("create genuinely different owned lock inode");
    drop(replacement); // This is a test-created file, never the resource's OwnedFd.
    assert!(matches!(resource.revalidate(), Err(ResourceError::Changed)));
    fs::remove_file(&lock).expect("remove only the owned replacement file");
    fs::rename(&original, &lock).expect("restore original locked file name");
    assert!(matches!(resource.revalidate(), Err(ResourceError::Retired)));
    resource
        .dispose()
        .expect("join original unlock and close after name restoration");
    let mut next = acquire(&profile);
    next.dispose()
        .expect("dispose genuinely reacquired original namespace");
}
#[cfg(windows)]
#[test]
fn windows_original_handles_deny_rename_until_actual_disposal() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let moved = tree.root.join("moved-profile");
    let mut resource = acquire(&profile);
    assert!(
        fs::rename(&profile, &moved).is_err(),
        "held native directory omits delete sharing"
    );
    assert!(profile.is_dir() && !moved.exists());
    resource
        .revalidate()
        .expect("denied rename did not replace original identity");
    resource.dispose().expect("dispose original handles");
    fs::rename(&profile, &moved).expect("real rename succeeds after physical close");
    let mut next = acquire(&moved);
    next.dispose().expect("dispose actual renamed resource");
}

#[cfg(windows)]
#[test]
fn windows_final_leaf_preparation_never_creates_intermediates_or_replaces_files() {
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let missing = tree.root.join("new-profile");
    let mut resource = match Resource::prepare_directory(&missing) {
        Ok(resource) => resource,
        Err(mut failure) => {
            let error = failure.error();
            failure
                .dispose()
                .expect("join real final-leaf preparation failure");
            panic!("owned final-leaf preparation failed: {error:?}");
        }
    };
    assert!(missing.is_dir());
    resource
        .revalidate()
        .expect("revalidate genuinely created private leaf");
    resource
        .dispose()
        .expect("dispose actual final-leaf resource");

    let absent_parent = tree.root.join("must-stay-absent");
    refusal!(
        Resource::prepare_directory(&absent_parent.join("profile")),
        ResourceError::Io
    );
    assert!(matches!(fs::symlink_metadata(&absent_parent), Err(error)
        if error.kind() == std::io::ErrorKind::NotFound));
    let existing = tree.root.join("existing-file");
    fs::write(&existing, b"DYTEST retained original bytes").expect("write owned ordinary file");
    refusal!(
        Resource::prepare_directory(&existing),
        ResourceError::InvalidPath
    );
    assert_eq!(
        fs::read(existing).expect("read unchanged original file"),
        b"DYTEST retained original bytes"
    );
}

#[test]
fn original_resource_and_real_inuse_failure_keep_custody_across_thread_moves() {
    use std::sync::mpsc;
    let tree = TemporaryTree::new();
    prove_fixture(&tree);
    let profile = tree.directory("profile");
    let original = acquire(&profile);
    let mut returned = std::thread::scope(|scope| {
        let moved_profile = profile.clone();
        let (ready_tx, ready_rx) = mpsc::channel();
        let (disposed_tx, disposed_rx) = mpsc::channel();
        let original_thread = scope.spawn(move || {
            let mut resource = original;
            resource
                .revalidate()
                .expect("actual identity matches the receiving thread");
            ready_tx.send(()).expect("report moved original ready");
            disposed_rx
                .recv()
                .expect("join separately moved failure disposal");
            resource
                .revalidate()
                .expect("failure disposal on another thread preserves the original");
            refusal!(
                Resource::acquire_directory(&moved_profile),
                ResourceError::InUse
            );
            resource.retire();
            assert!(matches!(resource.revalidate(), Err(ResourceError::Retired)));
            resource
        });
        ready_rx
            .recv()
            .expect("observe actual moved original revalidation");
        let failure = match Resource::acquire_directory(&profile) {
            Err(failure) => {
                assert!(matches!(failure.error(), ResourceError::InUse));
                failure
            }
            Ok(mut unexpected) => {
                unexpected
                    .dispose()
                    .expect("dispose unexpected second original");
                panic!("real original lock did not remain held after thread move");
            }
        };
        scope
            .spawn(move || {
                let mut failure = failure;
                failure
                    .dispose()
                    .expect("dispose real partial acquisition on receiving thread");
            })
            .join()
            .expect("join actual moved failure cleanup");
        disposed_tx
            .send(())
            .expect("report real failure cleanup completed");
        original_thread
            .join()
            .expect("return original owned resource after retirement")
    });
    assert!(matches!(returned.revalidate(), Err(ResourceError::Retired)));
    refusal!(Resource::acquire_directory(&profile), ResourceError::InUse);
    returned
        .dispose()
        .expect("physically dispose returned original on initiating thread");
    let mut next = acquire(&profile);
    next.revalidate()
        .expect("genuine new resource after original physical disposal");
    next.dispose()
        .expect("dispose genuinely reacquired resource");
}
