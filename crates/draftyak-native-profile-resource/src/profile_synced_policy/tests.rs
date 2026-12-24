use super::{
    PolicyPlatform, ProfileSyncedPolicyInput, ProfileSyncedPolicyRefusal,
    check_profile_synced_policy, is_known_synced_path,
};

fn check(
    platform: PolicyPlatform,
    spelling: &str,
    canonical: &str,
    canonical_home: Option<&str>,
) -> Result<(), ProfileSyncedPolicyRefusal> {
    check_profile_synced_policy(ProfileSyncedPolicyInput {
        platform,
        spelling,
        canonical,
        canonical_home,
    })
}

#[test]
fn recognizes_every_finite_component_family_with_either_separator() {
    let names = [
        "OneDrive",
        "ONEDRIVE",
        "OneDrive - Work",
        "OneDrive - ",
        "OneDrive-work",
        "OneDrive-",
        "Dropbox",
        "Dropbox()",
        "Dropbox (Team)",
        "Dropbox (nested(open)",
        "Google Drive",
        "GoogleDrive",
        "Google Drive-team",
        "GoogleDrive-",
        "iCloud",
        "iCloudDrive",
        "Nextcloud",
        "Syncthing",
        "Box",
        "Box-team",
        "Box-",
        "My Drive",
        "Shared Drives",
    ];
    for name in names {
        for separator in ['/', '\\'] {
            let path = format!("safe{separator}{name}{separator}profile");
            assert_eq!(is_known_synced_path(&path), Ok(true), "{path:?}");
        }
    }
    assert_eq!(
        is_known_synced_path(r"//safe\\OneDrive///profile"),
        Ok(true)
    );
}

#[test]
fn requires_the_entire_component_without_unicode_casefold_widening() {
    for name in [
        "myOneDrive",
        "OneDriveBackup",
        "OneDrive -work",
        "OneDrive work",
        "Dropbox.backup",
        "Dropbox (Team) extra",
        "Dropbox (Team))",
        "Dropbox (unclosed",
        "Dropbox Team",
        "Google  Drive",
        "Google Drive team",
        "iCloud Drive",
        "Nextcloud-old",
        "Syncthing-old",
        "Boxroom",
        "Box team",
        "My Drives",
        "Shared Drive",
        "\u{017f}yncthing",
        "\u{0131}cloud",
        "OneDr\u{0130}ve",
    ] {
        assert_eq!(
            is_known_synced_path(&format!("safe/{name}/profile")),
            Ok(false),
            "{name:?}"
        );
    }
    assert_eq!(is_known_synced_path("ordinary\0component"), Ok(false));
}

#[test]
fn rejects_even_one_terminal_line_terminator_on_a_recognized_component() {
    for name in ["OneDrive", "Dropbox", "Google Drive", "Box", "My Drive"] {
        for line in ['\n', '\r', '\u{2028}', '\u{2029}'] {
            let terminal = format!("safe/{name}{line}");
            assert_eq!(is_known_synced_path(&terminal), Ok(false), "{terminal:?}");
            let interior = format!("safe/{name}{line}/profile");
            assert_eq!(is_known_synced_path(&interior), Ok(false), "{interior:?}");
        }
    }
}

#[test]
fn dot_suffixes_and_dropbox_parentheses_preserve_their_different_line_rules() {
    for line in ['\n', '\r', '\u{2028}', '\u{2029}'] {
        for name in ["OneDrive-work", "GoogleDrive-team", "Box-team"] {
            let path = format!("safe/{name}{line}continued/profile");
            assert_eq!(is_known_synced_path(&path), Ok(false), "{path:?}");
        }
        let inside = format!("safe/Dropbox (team{line}continued)/profile");
        assert_eq!(is_known_synced_path(&inside), Ok(true), "{inside:?}");
        let after = format!("safe/Dropbox (team){line}/profile");
        assert_eq!(is_known_synced_path(&after), Ok(false), "{after:?}");
    }
    assert_eq!(is_known_synced_path("Dropbox (team/other)"), Ok(false));
    assert_eq!(is_known_synced_path(r"Dropbox (team\other)"), Ok(false));
}

#[test]
fn dropbox_uses_the_complete_ecmascript_whitespace_set_including_bom() {
    let whitespace = [
        '\u{0009}', '\u{000a}', '\u{000b}', '\u{000c}', '\u{000d}', '\u{0020}', '\u{00a0}',
        '\u{1680}', '\u{2000}', '\u{2001}', '\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}',
        '\u{2006}', '\u{2007}', '\u{2008}', '\u{2009}', '\u{200a}', '\u{2028}', '\u{2029}',
        '\u{202f}', '\u{205f}', '\u{3000}', '\u{feff}',
    ];
    for value in whitespace {
        let path = format!("safe/Dropbox{value}(Team)/profile");
        assert_eq!(is_known_synced_path(&path), Ok(true), "{path:?}");
    }
    for value in ['\u{0085}', '\u{180e}', '\u{200b}'] {
        let path = format!("safe/Dropbox{value}(Team)/profile");
        assert_eq!(is_known_synced_path(&path), Ok(false), "{path:?}");
    }
    assert_eq!(
        is_known_synced_path("safe/Dropbox \t\u{feff}(Team)/profile"),
        Ok(true)
    );
    assert_eq!(
        is_known_synced_path("safe/Dropbox\u{feff}/profile"),
        Ok(false)
    );
}

#[test]
fn library_markers_require_an_adjacent_complete_pair() {
    for path in [
        "safe/Library/CloudStorage/profile",
        "safe/LIBRARY/mobile documents/profile",
        r"safe\Library\CloudStorage\profile",
        r"safe/Library\Mobile Documents/profile",
        "safe/Library///CloudStorage/profile",
    ] {
        assert_eq!(is_known_synced_path(path), Ok(true), "{path:?}");
    }
    for path in [
        "safe/CloudStorage/profile",
        "safe/Mobile Documents/profile",
        "safe/Library/profile",
        "safe/Library/other/CloudStorage/profile",
        "safe/LibraryExtra/CloudStorage/profile",
        "safe/Library/CloudStorageExtra/profile",
        "safe/Library/CloudStorage\n/profile",
        "safe/Library/Mobile Documents\u{2028}/profile",
    ] {
        assert_eq!(is_known_synced_path(path), Ok(false), "{path:?}");
    }
}

#[test]
fn spelling_classification_does_not_resolve_dot_segments_or_claim_local_storage() {
    assert_eq!(is_known_synced_path("safe/OneDrive/../profile"), Ok(true));
    assert_eq!(is_known_synced_path("safe/../OneDrive/profile"), Ok(true));
    assert_eq!(
        is_known_synced_path("ordinary/unknown-sync-client/profile"),
        Ok(false)
    );
}

#[test]
fn the_path_bound_is_one_to_4096_utf16_units_not_utf8_bytes_or_scalars() {
    use ProfileSyncedPolicyRefusal::InvalidPath;

    assert_eq!(is_known_synced_path(""), Err(InvalidPath));
    assert_eq!(is_known_synced_path(&"x".repeat(4096)), Ok(false));
    assert_eq!(is_known_synced_path(&"x".repeat(4097)), Err(InvalidPath));
    assert_eq!(is_known_synced_path(&"\u{00e9}".repeat(4096)), Ok(false));
    assert_eq!(
        is_known_synced_path(&"\u{00e9}".repeat(4097)),
        Err(InvalidPath)
    );
    assert_eq!(is_known_synced_path(&"\u{1f4a5}".repeat(2048)), Ok(false));
    assert_eq!(
        is_known_synced_path(&"\u{1f4a5}".repeat(2049)),
        Err(InvalidPath)
    );
    let exact_match = format!("{}/OneDrive", "x".repeat(4087));
    let too_long_match = format!("{}/OneDrive", "x".repeat(4088));
    assert_eq!(is_known_synced_path(&exact_match), Ok(true));
    assert_eq!(is_known_synced_path(&too_long_match), Err(InvalidPath));
}

#[test]
fn an_unavailable_home_only_refuses_an_initially_known_sync_match() {
    use PolicyPlatform::{Posix, Windows};
    use ProfileSyncedPolicyRefusal::SyncedPath;

    assert_eq!(
        check(Posix, "/var/local/profile", "/var/local/profile", None),
        Ok(())
    );
    assert_eq!(
        check(
            Posix,
            "/var/local/profile",
            "/var/local/profile",
            Some("unused-relative-home")
        ),
        Ok(())
    );
    assert_eq!(
        check(Windows, r"X:\Data\Profile", r"X:\Data\Profile", None),
        Ok(())
    );
    assert_eq!(
        check(Posix, "/home/Box/profile", "/home/Box/profile", None),
        Err(SyncedPath)
    );
    assert_eq!(
        check(
            Windows,
            r"X:\profiles\Box\Profile",
            r"X:\profiles\Box\Profile",
            None
        ),
        Err(SyncedPath)
    );
}

#[test]
fn posix_home_exception_only_removes_the_exact_home_basename() {
    use PolicyPlatform::Posix;
    use ProfileSyncedPolicyRefusal::SyncedPath;

    assert_eq!(
        check(
            Posix,
            "/home/Box/profile",
            "/home/Box/profile",
            Some("/home/Box")
        ),
        Ok(())
    );
    for (canonical, home) in [
        ("/home/Box", "/home/Box"),
        ("/home/Box/profile", "/home/box"),
        ("/home/Box-other/profile", "/home/Box"),
        ("/home/Box/profile", "/home/Box/profile/deeper"),
        ("/OneDrive/profile", "/"),
        ("/OneDrive/Box/profile", "/OneDrive/Box"),
        ("/home/Box/Dropbox/profile", "/home/Box"),
        (
            "/Library/CloudStorage/Box/profile",
            "/Library/CloudStorage/Box",
        ),
        ("/home/Box/Library/Mobile Documents/profile", "/home/Box"),
    ] {
        assert_eq!(
            check(Posix, canonical, canonical, Some(home)),
            Err(SyncedPath),
            "{canonical:?} under {home:?}"
        );
    }
}

#[test]
fn windows_home_relative_comparison_is_case_insensitive_but_component_bounded() {
    use PolicyPlatform::Windows;
    use ProfileSyncedPolicyRefusal::SyncedPath;

    for home in [r"X:\profiles\Box", r"x:\profiles\box", r"X:\PROFILES\BOX"] {
        assert_eq!(
            check(
                Windows,
                r"X:\profiles\Box\Profile",
                r"X:\profiles\Box\Profile",
                Some(home)
            ),
            Ok(()),
            "{home:?}"
        );
    }
    for (canonical, home) in [
        (r"X:\profiles\Box", r"X:\profiles\Box"),
        (r"X:\profiles\Box-other\Profile", r"X:\profiles\Box"),
        (
            r"X:\profiles\Box\Profile",
            r"X:\profiles\Box\Profile\Deeper",
        ),
        (r"X:\Box\Profile", r"X:\"),
        (r"Y:\profiles\Box\Profile", r"X:\profiles\Box"),
        (r"X:\OneDrive\Box\Profile", r"X:\OneDrive\Box"),
        (r"X:\profiles\Box\Dropbox\Profile", r"X:\profiles\Box"),
        (
            r"X:\Library\CloudStorage\Box\Profile",
            r"X:\Library\CloudStorage\Box",
        ),
        (
            r"X:\profiles\Box\Library\Mobile Documents\Profile",
            r"X:\profiles\Box",
        ),
    ] {
        assert_eq!(
            check(Windows, canonical, canonical, Some(home)),
            Err(SyncedPath),
            "{canonical:?} under {home:?}"
        );
    }
}

#[test]
fn windows_raw_spelling_refusals_precede_canonical_sync_classification() {
    use PolicyPlatform::Windows;
    use ProfileSyncedPolicyRefusal::InvalidPath;

    for spelling in [
        r"\\server\share\Profile",
        r"\\?\X:\Data\Profile",
        r"X:Data\Profile",
        r"X:/Data/Profile",
        r"\Data\Profile",
        r"X:\Data.\Profile",
        r"X:\Data \Profile",
        r"X:\Data\Profile.",
        "X:\\Data\\Profile ",
    ] {
        assert_eq!(
            check(Windows, spelling, r"X:\OneDrive\Profile", None),
            Err(InvalidPath),
            "{spelling:?}"
        );
    }
}

#[test]
fn exact_canonical_identity_is_required_after_the_synced_policy() {
    use PolicyPlatform::{Posix, Windows};
    use ProfileSyncedPolicyRefusal::{InvalidPath, SyncedPath};

    assert_eq!(
        check(Posix, "/var/local/alias", "/var/local/profile", None),
        Err(InvalidPath)
    );
    assert_eq!(
        check(Windows, r"X:\Data\Profile", r"x:\Data\Profile", None),
        Err(InvalidPath)
    );
    assert_eq!(
        check(Windows, r"X:\Data/Profile", r"X:\Data\Profile", None),
        Err(InvalidPath)
    );
    assert_eq!(
        check(Posix, "/var/local/alias", "/home/Box/profile", None),
        Err(SyncedPath)
    );
    assert_eq!(
        check(Windows, r"X:\Data\Alias", r"X:\profiles\Box\Profile", None),
        Err(SyncedPath)
    );
    assert_eq!(
        check(
            Posix,
            "/var/local/alias",
            "/home/Box/profile",
            Some("/home/Box")
        ),
        Err(InvalidPath)
    );
}

#[test]
fn home_exception_covers_all_families_and_library_pairs_at_the_home_boundary() {
    use PolicyPlatform::{Posix, Windows};

    for name in [
        "Box",
        "OneDrive - Work",
        "Dropbox (Team)",
        "Google Drive",
        "iCloudDrive",
        "Nextcloud",
        "Syncthing",
        "My Drive",
        "Shared Drives",
    ] {
        let home = format!("/profiles/{name}");
        let canonical = format!("{home}/state");
        assert_eq!(
            check(Posix, &canonical, &canonical, Some(&home)),
            Ok(()),
            "{name:?}"
        );
        let home = format!(r"X:\profiles\{name}");
        let canonical = format!(r"{home}\state");
        assert_eq!(
            check(Windows, &canonical, &canonical, Some(&home)),
            Ok(()),
            "{name:?}"
        );
    }
    // Only the home folder's own name is excused, not the folders above and below it.
    for (canonical, home) in [
        ("/profiles/Library/CloudStorage/state", "/profiles/Library"),
        (
            "/profiles/Library/Mobile Documents/state",
            "/profiles/Library",
        ),
        (
            "/profiles/Library/CloudStorage/state",
            "/profiles/Library/CloudStorage",
        ),
        (
            "/profiles/Library/Mobile Documents/state",
            "/profiles/Library/Mobile Documents",
        ),
    ] {
        assert_eq!(
            check(Posix, canonical, canonical, Some(home)),
            Ok(()),
            "{home:?}"
        );
    }
    for (canonical, home) in [
        (
            r"X:\profiles\Library\CloudStorage\state",
            r"X:\profiles\Library",
        ),
        (
            r"X:\profiles\Library\Mobile Documents\state",
            r"X:\profiles\Library",
        ),
        (
            r"X:\profiles\Library\CloudStorage\state",
            r"X:\profiles\Library\CloudStorage",
        ),
        (
            r"X:\profiles\Library\Mobile Documents\state",
            r"X:\profiles\Library\Mobile Documents",
        ),
    ] {
        assert_eq!(
            check(Windows, canonical, canonical, Some(home)),
            Ok(()),
            "{home:?}"
        );
    }
}

#[test]
fn posix_home_comparison_does_not_treat_backslash_as_a_native_separator() {
    use PolicyPlatform::Posix;
    use ProfileSyncedPolicyRefusal::SyncedPath;

    assert_eq!(
        check(
            Posix,
            r"/profiles/Box\state",
            r"/profiles/Box\state",
            Some("/profiles/Box")
        ),
        Err(SyncedPath)
    );
    assert_eq!(
        check(
            Posix,
            r"/profiles/Box\Account/state",
            r"/profiles/Box\Account/state",
            Some(r"/profiles/Box\Account"),
        ),
        Ok(())
    );
}

#[test]
fn windows_home_relationship_uses_unicode_lowercase_separately_from_sync_names() {
    use PolicyPlatform::Windows;
    use ProfileSyncedPolicyRefusal::SyncedPath;

    for (home, canonical) in [
        ("X:\\\u{00d6}\\Box", "x:\\\u{00f6}\\Box\\state"),
        ("X:\\\u{0130}\\Box", "x:\\i\u{0307}\\Box\\state"),
        ("X:\\i\u{0307}\\Box", "x:\\\u{0130}\\Box\\state"),
        (
            "X:\\\u{039f}\u{03a3}\\Box",
            "x:\\\u{03bf}\u{03c2}\\Box\\state",
        ),
    ] {
        assert_eq!(check(Windows, canonical, canonical, Some(home)), Ok(()));
    }
    for (home, canonical) in [
        (
            "X:\\\u{039f}\u{03a3}\\Box",
            "x:\\\u{03bf}\u{03c3}\\Box\\state",
        ),
        (
            "X:\\\u{03bf}\u{03c2}\\Box",
            "x:\\\u{03bf}\u{03c3}\\Box\\state",
        ),
    ] {
        assert_eq!(
            check(Windows, canonical, canonical, Some(home)),
            Err(SyncedPath)
        );
    }
}
