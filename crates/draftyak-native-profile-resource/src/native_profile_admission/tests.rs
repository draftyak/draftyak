use super::{MAX_COMPONENTS, MAX_PATH_UNITS, is_supported_location};
use std::path::{Path, PathBuf};

fn root() -> PathBuf {
    PathBuf::from(if cfg!(windows) { r"C:\" } else { "/" })
}

#[test]
fn only_absolute_paths_below_a_root_and_without_dot_segments_are_supported() {
    assert!(is_supported_location(&root().join("profile")));
    assert!(!is_supported_location(&root()));
    for path in ["", "profile", ".", "..", "profile/../other"] {
        assert!(!is_supported_location(Path::new(path)), "{path:?}");
    }
    for path in [".", "..", "./profile", "profile/.", "profile/../other"] {
        assert!(!is_supported_location(&root().join(path)), "{path:?}");
    }
}

#[test]
fn length_and_depth_are_bounded() {
    let longest = MAX_PATH_UNITS - root().as_os_str().len();
    assert!(is_supported_location(&root().join("a".repeat(longest))));
    assert!(!is_supported_location(
        &root().join("a".repeat(longest + 1))
    ));
    let deepest: PathBuf = std::iter::repeat_n("d", MAX_COMPONENTS).collect();
    assert!(is_supported_location(&root().join(&deepest)));
    assert!(!is_supported_location(&root().join(deepest).join("d")));
}

#[cfg(windows)]
#[test]
fn network_device_and_drive_relative_paths_are_not_supported() {
    for path in [
        r"\\dytest.invalid\share\profile",
        r"\\.\C:\DYTEST_PROFILE",
        r"\\?\C:\DYTEST_PROFILE",
        r"\\?\UNC\dytest.invalid\share\profile",
        r"C:profile",
        r"\profile",
    ] {
        assert!(!is_supported_location(Path::new(path)), "{path}");
    }
}
