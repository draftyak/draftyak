//! The profile directory that one app process owns at a time: who may touch it, where it may lie,
//! and the lock that keeps a second process out.

use std::path::{Component, Path};

const MAX_PATH_UNITS: usize = 4096;
const MAX_COMPONENTS: usize = 64;

#[allow(unsafe_code)]
mod canonical_home;
#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
mod macos_acl;
mod owner;
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[allow(unsafe_code)]
mod unix;
#[cfg(windows)]
#[allow(unsafe_code)]
mod windows;

#[cfg(windows)]
pub(crate) use canonical_home::local_app_data;
pub use owner::{NativeProfileAcquireFailure, NativeProfileOwner, NativeProfileResourceError};

/// An absolute path below the root of a local disk, without dot segments and within the bounds.
fn is_supported_location(directory: &Path) -> bool {
    native_units(directory) <= MAX_PATH_UNITS
        && supported_prefix(directory)
        && directory.is_absolute()
        && !has_dot_component(directory)
        && (1..=MAX_COMPONENTS).contains(
            &directory
                .components()
                .filter(|component| matches!(component, Component::Normal(_)))
                .count(),
        )
}

#[cfg(windows)]
fn supported_prefix(directory: &Path) -> bool {
    matches!(
        directory.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), std::path::Prefix::Disk(_))
    )
}

#[cfg(unix)]
fn supported_prefix(_: &Path) -> bool {
    true
}

#[cfg(windows)]
fn native_units(directory: &Path) -> usize {
    use std::os::windows::ffi::OsStrExt;
    directory
        .as_os_str()
        .encode_wide()
        .take(MAX_PATH_UNITS + 1)
        .count()
}

#[cfg(unix)]
fn native_units(directory: &Path) -> usize {
    directory.as_os_str().len()
}

#[cfg(windows)]
fn has_dot_component(directory: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    directory
        .as_os_str()
        .encode_wide()
        .collect::<Vec<_>>()
        .split(|unit| *unit == u16::from(b'/') || *unit == u16::from(b'\\'))
        .any(|part| part == [u16::from(b'.')] || part == [u16::from(b'.'), u16::from(b'.')])
}

#[cfg(unix)]
fn has_dot_component(directory: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    directory
        .as_os_str()
        .as_bytes()
        .split(|unit| *unit == b'/')
        .any(|part| part == b"." || part == b"..")
}

#[cfg(test)]
mod resource_tests;
#[cfg(test)]
pub(crate) mod test_base;
#[cfg(test)]
mod tests;

#[cfg(all(test, target_os = "macos"))]
#[allow(unsafe_code)]
mod macos_acl_tests;
