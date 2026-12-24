use super::matches_profile_directory;
use std::path::{Path, PathBuf};

#[cfg(windows)]
const FIXTURE_BASE: &str = r"C:\Users\fixture\AppData\Local";
#[cfg(not(windows))]
const FIXTURE_BASE: &str = "/home/fixture/.local/share";

fn directory(leaf: &str) -> PathBuf {
    Path::new(FIXTURE_BASE).join(leaf)
}

#[test]
fn selected_identifiers_match_only_their_absolute_profile_directories() {
    assert!(matches_profile_directory(
        &directory("draftyak"),
        "com.draftyak.client",
    ));
    assert!(matches_profile_directory(
        &directory("draftyak-team-2"),
        "com.draftyak.client.team-2",
    ));
    assert!(!matches_profile_directory(
        &directory("draftyak-team-2"),
        "com.draftyak.client.team-3",
    ));
    assert!(!matches_profile_directory(
        &directory("draftyak-team-2"),
        "com.draftyak.client",
    ));
    assert!(!matches_profile_directory(
        &directory("draftyak-team-2"),
        "com.draftyak.other.team-2",
    ));
    assert!(!matches_profile_directory(
        Path::new("draftyak"),
        "com.draftyak.client",
    ));
}

#[test]
fn named_profile_validation_preserves_slug_boundaries() {
    for slug in ["a", "0123456789abcdefghijklmnopqrstuv"] {
        assert!(matches_profile_directory(
            &directory(&format!("draftyak-{slug}")),
            &format!("com.draftyak.client.{slug}"),
        ));
    }

    for slug in [
        "",
        "0123456789abcdefghijklmnopqrstuvw",
        "Team",
        "-team",
        "team-",
        "my_team",
    ] {
        assert!(
            !matches_profile_directory(
                &directory(&format!("draftyak-{slug}")),
                &format!("com.draftyak.client.{slug}"),
            ),
            "invalid slug {slug:?}",
        );
    }
}

#[cfg(unix)]
#[test]
fn non_utf8_profile_leaf_is_rejected() {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

    let directory = Path::new(FIXTURE_BASE).join(OsStr::from_bytes(b"draftyak-\xff"));
    assert!(!matches_profile_directory(
        &directory,
        "com.draftyak.client.team",
    ));
}
