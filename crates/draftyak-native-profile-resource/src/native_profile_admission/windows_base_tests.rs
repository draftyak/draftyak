use super::*;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::windows::fs::MetadataExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_BASE_FIXTURE: AtomicU64 = AtomicU64::new(0);
const CONTENT: &[u8] = b"DYTEST native base ordinary-file sentinel\n";

struct OwnedResource {
    inner: WindowsProfileResource,
    cleanup_safe: Arc<AtomicBool>,
}

impl OwnedResource {
    fn dispose(&mut self) -> Result<(), WindowsResourceError> {
        let result = self.inner.dispose();
        if result.is_err() {
            self.cleanup_safe.store(false, Ordering::SeqCst);
        }
        result
    }
}
impl Drop for OwnedResource {
    fn drop(&mut self) {
        let _ = self.dispose();
    }
}

struct HeldRead {
    slot: HandleSlot,
    cleanup_safe: Arc<AtomicBool>,
}
impl HeldRead {
    fn new(file: File, cleanup_safe: &Arc<AtomicBool>) -> Self {
        Self {
            slot: unsafe { HandleSlot::acquired(file.into_raw_handle() as HANDLE) },
            cleanup_safe: Arc::clone(cleanup_safe),
        }
    }
    fn raw(&self) -> HANDLE {
        self.slot.raw().expect("retained ordinary file retired")
    }
    fn close(&mut self) -> Result<(), WindowsResourceError> {
        let result = self.slot.close_once();
        if result.is_err() {
            self.cleanup_safe.store(false, Ordering::SeqCst);
        }
        result
    }
}
impl Drop for HeldRead {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

struct Fixture {
    namespace: PathBuf,
    canonical_base: PathBuf,
    unique_name: OsString,
    root: PathBuf,
    directories: Vec<PathBuf>,
    locks: Vec<PathBuf>,
    files: Vec<PathBuf>,
    cleanup_safe: Arc<AtomicBool>,
    cleaned: bool,
}

impl Fixture {
    fn new() -> Self {
        let base = crate::native_profile_admission::test_base::trusted_base();
        let canonical_base = fs::canonicalize(&base).expect("temporary base unavailable");
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("fixture clock unavailable")
            .as_nanos();
        let unique_name = OsString::from(format!(
            "DYTEST-native-base-{}-{nonce}-{}",
            std::process::id(),
            NEXT_BASE_FIXTURE.fetch_add(1, Ordering::SeqCst)
        ));
        let namespace = base.join(&unique_name);
        fs::create_dir(&namespace).expect("exclusive temporary namespace unavailable");
        let root = namespace.join("private");
        let fixture = Self {
            namespace,
            canonical_base,
            unique_name,
            root: root.clone(),
            directories: vec![root.clone()],
            locks: vec![root.join(LOCK_NAME)],
            files: Vec::new(),
            cleanup_safe: Arc::new(AtomicBool::new(true)),
            cleaned: false,
        };
        let mut setup = fixture.wrap(WindowsProfileResource::prepare_directory(&root));
        setup
            .dispose()
            .expect("real private fixture setup disposal failed");
        drop(setup);
        fixture
    }

    fn wrap(&self, result: Result<WindowsProfileResource, WindowsAcquireFailure>) -> OwnedResource {
        match result {
            Ok(inner) => OwnedResource {
                inner,
                cleanup_safe: Arc::clone(&self.cleanup_safe),
            },
            Err(mut failure) => {
                let error = failure.error();
                if failure.dispose().is_err() {
                    self.cleanup_safe.store(false, Ordering::SeqCst);
                }
                panic!("actual temporary resource refused: {error:?}");
            }
        }
    }

    fn native(&self, path: &Path) -> OwnedResource {
        self.wrap(WindowsProfileResource::acquire_path(
            path,
            DirectoryMode::NativeLocation,
        ))
    }

    fn refused(&self, path: &Path) -> WindowsResourceError {
        match WindowsProfileResource::acquire_path(path, DirectoryMode::NativeLocation) {
            Err(mut failure) => {
                let error = failure.error();
                let disposed = failure.dispose();
                if disposed.is_err() {
                    self.cleanup_safe.store(false, Ordering::SeqCst);
                }
                assert!(
                    disposed.is_ok(),
                    "refused native preparation retained uncertain resources"
                );
                error
            }
            Ok(inner) => {
                let mut unexpected = OwnedResource {
                    inner,
                    cleanup_safe: Arc::clone(&self.cleanup_safe),
                };
                unexpected
                    .dispose()
                    .expect("unexpected native resource disposal failed");
                panic!("unsafe native preparation succeeded");
            }
        }
    }

    fn create_ordinary_file(&self, path: &Path) -> SecurityStamp {
        assert!(path.parent() == Some(self.root.as_path()));
        let mut parent = self.wrap(WindowsProfileResource::acquire_directory(&self.root));
        parent
            .inner
            .make_creation_security()
            .expect("native fixture security unavailable");
        parent
            .inner
            .verify_open_anchors()
            .expect("private fixture prefix changed");
        let name: Vec<u16> = path
            .file_name()
            .expect("fixture file basename missing")
            .encode_wide()
            .collect();
        valid_component(&name).expect("invalid fixture file basename");
        let text = UNICODE_STRING {
            Length: (name.len() * 2) as u16,
            MaximumLength: (name.len() * 2) as u16,
            Buffer: name.as_ptr() as *mut u16,
        };
        let attributes = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: parent
                .inner
                .anchors
                .last()
                .expect("private parent missing")
                .handle
                .raw()
                .expect("private parent retired"),
            ObjectName: &text,
            Attributes: 0,
            SecurityDescriptor: parent
                .inner
                .creation_security
                .as_ref()
                .expect("private creation descriptor missing")
                .0
                .cast(),
            SecurityQualityOfService: null(),
        };
        let mut raw = null_mut();
        let mut io: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
        let status = unsafe {
            NtCreateFile(
                &mut raw,
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | SYNCHRONIZE,
                &attributes,
                &mut io,
                null(),
                FILE_ATTRIBUTE_NORMAL,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                FILE_CREATE,
                FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
                null(),
                0,
            )
        };
        if status != 0 || raw.is_null() {
            self.cleanup_safe.store(false, Ordering::SeqCst);
            panic!("exclusive native ordinary-file creation failed");
        }
        let mut file = unsafe { File::from_raw_handle(raw) };
        let written = file.write_all(CONTENT).and_then(|_| file.sync_all());
        let snapshot = parent
            .inner
            .read_security(file.as_raw_handle() as HANDLE, SecurityScope::Leaf);
        close_owned_file(file, &self.cleanup_safe).expect("native fixture file close failed");
        parent
            .inner
            .free_creation_security()
            .expect("native fixture security free failed");
        parent
            .dispose()
            .expect("native fixture parent disposal failed");
        drop(parent);
        written.expect("native fixture file write failed");
        snapshot.expect("native fixture file permissions invalid")
    }

    fn cleanup(&mut self) -> Result<(), &'static str> {
        if self.cleaned {
            return Ok(());
        }
        if !self.cleanup_safe.load(Ordering::SeqCst) {
            return Err("native disposal uncertain");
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
        for path in self.locks.iter().chain(self.files.iter()) {
            self.remove_known_file(path, &resolved)?;
        }
        for path in self.directories.iter().rev() {
            let metadata = match fs::symlink_metadata(path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err("known directory inspection failed"),
            };
            if !ordinary_directory(&metadata) || !self.resolves_to_known(path, &resolved)? {
                return Err("known directory changed");
            }
            fs::remove_dir(path).map_err(|_| "known directory not empty or removable")?;
        }
        fs::remove_dir(&self.namespace).map_err(|_| "namespace not empty or removable")?;
        self.cleaned = true;
        Ok(())
    }

    fn resolves_to_known(&self, path: &Path, resolved: &Path) -> Result<bool, &'static str> {
        let relative = path
            .strip_prefix(&self.namespace)
            .map_err(|_| "known path escaped")?;
        if relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err("known path has nonliteral components");
        }
        Ok(fs::canonicalize(path).ok().as_deref() == Some(resolved.join(relative).as_path()))
    }

    fn remove_known_file(&self, path: &Path, resolved: &Path) -> Result<(), &'static str> {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("known file inspection failed"),
        };
        if !metadata.file_type().is_file()
            || metadata.file_type().is_symlink()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || !self.resolves_to_known(path, resolved)?
        {
            return Err("known file changed");
        }
        fs::remove_file(path).map_err(|_| "known disposed fixture file removal failed")
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.cleanup().is_err() && !std::thread::panicking() {
            panic!("owned native-base fixture cleanup refused");
        }
    }
}

fn ordinary_directory(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_dir()
        && !metadata.file_type().is_symlink()
        && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn close_owned_file(
    file: File,
    cleanup_safe: &Arc<AtomicBool>,
) -> Result<(), WindowsResourceError> {
    let mut slot = unsafe { HandleSlot::acquired(file.into_raw_handle() as HANDLE) };
    let result = slot.close_once();
    if result.is_err() {
        cleanup_safe.store(false, Ordering::SeqCst);
    }
    result
}

#[test]
fn native_mode_prepares_missing_base_nested_and_leaf_with_private_handles_and_only_leaf_lock() {
    let mut fixture = Fixture::new();
    let base = fixture.root.join("new-base");
    let nested = base.join("nested");
    let leaf = nested.join("profile");
    fixture
        .directories
        .extend([base.clone(), nested.clone(), leaf.clone()]);
    fixture.locks.push(leaf.join(LOCK_NAME));
    assert!(
        matches!(fs::symlink_metadata(&base), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    );
    let mut owner = fixture.native(&leaf);
    let actual_user = owner
        .inner
        .effective_user()
        .expect("actual effective user unavailable");
    assert!(actual_user == owner.inner.user);
    let handles: Vec<HANDLE> = owner
        .inner
        .anchors
        .iter()
        .rev()
        .take(3)
        .map(|anchor| {
            anchor
                .handle
                .raw()
                .expect("new native directory not retained")
        })
        .collect();
    assert_eq!(handles.len(), 3);
    for handle in handles {
        let security = owner
            .inner
            .read_security(handle, SecurityScope::Leaf)
            .expect("actual new directory security invalid");
        assert!(security.owner == actual_user);
        assert!(security.control & SE_DACL_PROTECTED != 0);
        assert_eq!(security.aces.len(), 1);
        let ace = &security.aces[0];
        assert!(
            ace.kind == ACCESS_ALLOWED_ACE_TYPE as u8
                && ace.flags == 0
                && ace.mask == FILE_ALL_ACCESS
                && ace.sid == actual_user
        );
    }
    for directory in [&base, &nested, &leaf] {
        assert!(ordinary_directory(
            &fs::symlink_metadata(directory).expect("new native directory missing")
        ));
    }
    for directory in [&base, &nested] {
        assert!(matches!(fs::symlink_metadata(directory.join(LOCK_NAME)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound));
    }
    assert!(
        fs::symlink_metadata(leaf.join(LOCK_NAME))
            .expect("native leaf lock missing")
            .is_file()
    );
    assert!(matches!(
        fixture.refused(&leaf),
        WindowsResourceError::InUse
    ));
    owner
        .inner
        .revalidate()
        .expect("failed contender disturbed real original lock or owner");
    owner
        .dispose()
        .expect("actual native preparation disposal failed");
    drop(owner);
    let mut fresh = fixture.wrap(WindowsProfileResource::acquire_directory(&leaf));
    fresh
        .inner
        .revalidate()
        .expect("prepared data did not allow a new real acquisition");
    fresh
        .dispose()
        .expect("fresh prepared-data disposal failed");
    drop(fresh);
    fixture
        .cleanup()
        .expect("bounded native-base cleanup failed");
}

#[test]
fn a_place_in_the_home_folder_is_the_accounts_own_whoever_owns_the_folders() {
    const ADMINISTRATORS: [u8; 16] = [1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 32, 2, 0, 0];
    let fixture = Fixture::new();
    let mut held = fixture.wrap(WindowsProfileResource::acquire_directory(&fixture.root));
    let resource = &mut held.inner;
    let own_place = |resource: &mut WindowsProfileResource| {
        resource
            .stands_in_own_place()
            .expect("the account's home folder is known")
    };
    for anchor in &mut resource.anchors {
        anchor.security.owner = ADMINISTRATORS.to_vec();
    }
    assert!(own_place(resource));
    // The folder of all accounts and the drive lie above the home folder.
    let home = resource.anchors.split_off(2);
    assert!(!own_place(resource));
    let accounts = resource.anchors.split_off(1);
    assert!(!own_place(resource));
    resource.anchors[0].security.owner = resource.user.clone();
    assert!(own_place(resource));
    resource.anchors.extend(accounts);
    resource.anchors.extend(home);
}

#[test]
fn full_remaining_synced_policy_refuses_before_first_missing_base_creation() {
    let mut fixture = Fixture::new();
    let first = fixture.root.join("never-created");
    let leaf = first.join("OneDrive").join("profile");
    assert!(matches!(
        fixture.refused(&leaf),
        WindowsResourceError::SyncedPath
    ));
    assert!(
        matches!(fs::symlink_metadata(&first), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
    );
    let mut root = fixture.wrap(WindowsProfileResource::acquire_directory(&fixture.root));
    root.inner
        .revalidate()
        .expect("refused preparation changed the existing private anchor");
    root.dispose().expect("private anchor disposal failed");
    drop(root);
    fixture
        .cleanup()
        .expect("policy-refusal fixture cleanup failed");
}

#[test]
fn ordinary_file_in_native_base_is_refused_without_replacement_data_or_permission_repair() {
    let mut fixture = Fixture::new();
    let ordinary = fixture.root.join("ordinary");
    fixture.files.push(ordinary.clone());
    let before = fixture.create_ordinary_file(&ordinary);
    let file = OpenOptions::new()
        .read(true)
        .open(&ordinary)
        .expect("ordinary fixture read open failed");
    let mut original = HeldRead::new(file, &fixture.cleanup_safe);
    let original_id =
        file_identity(original.raw(), Kind::Lock).expect("ordinary fixture identity unavailable");
    let target = ordinary.join("child").join("profile");
    assert!(matches!(
        fixture.refused(&target),
        WindowsResourceError::InvalidPath
    ));
    assert!(fs::read(&ordinary).expect("ordinary fixture data unavailable") == CONTENT);
    let file = OpenOptions::new()
        .read(true)
        .open(&ordinary)
        .expect("ordinary fixture reopen failed");
    assert!(
        file_identity(file.as_raw_handle() as HANDLE, Kind::Lock)
            .expect("ordinary fixture identity changed")
            == original_id
    );
    let mut root = fixture.wrap(WindowsProfileResource::acquire_directory(&fixture.root));
    let after = root
        .inner
        .read_security(file.as_raw_handle() as HANDLE, SecurityScope::Leaf)
        .expect("ordinary fixture permissions changed");
    close_owned_file(file, &fixture.cleanup_safe)
        .expect("ordinary verification handle close failed");
    assert!(before == after);
    original
        .close()
        .expect("original ordinary handle close failed");
    drop(original);
    root.dispose()
        .expect("ordinary-file refusal anchor disposal failed");
    drop(root);
    assert!(matches!(fs::symlink_metadata(ordinary.join("child")),
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory)));
    fixture
        .cleanup()
        .expect("ordinary-file fixture cleanup failed");
}
