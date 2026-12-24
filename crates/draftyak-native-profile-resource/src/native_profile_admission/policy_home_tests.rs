use super::policy_home_spelling;
use crate::profile_synced_policy::{
    PolicyPlatform, ProfileSyncedPolicyInput, check_profile_synced_policy,
};

#[test]
fn ordinary_and_native_verbatim_disk_home_data_have_the_same_policy_spelling() {
    let ordinary = r"C:\DYTEST\OneDrive";
    let path = r"C:\DYTEST\OneDrive\profile";
    for value in [ordinary, r"\\?\C:\DYTEST\OneDrive"] {
        let adapted = policy_home_spelling(value);
        assert_eq!(adapted, Some(ordinary));
        assert_eq!(
            check_profile_synced_policy(ProfileSyncedPolicyInput {
                platform: PolicyPlatform::Windows,
                spelling: path,
                canonical: path,
                canonical_home: adapted,
            }),
            Ok(()),
        );
    }
    let unicode = "C:\\DYTEST\\naïve\\家";
    assert_eq!(policy_home_spelling(unicode), Some(unicode));
}

#[test]
fn incompatible_or_nonlocal_home_roots_never_become_an_ordinary_disk_home() {
    for value in [
        r"DYTEST\OneDrive",
        r"C:DYTEST\OneDrive",
        r"C:\",
        r"\\server\share\DYTEST",
        r"\\?\UNC\server\share\DYTEST",
        r"\\.\C:\DYTEST",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1\DYTEST",
        r"\\?\Volume{11111111-1111-1111-1111-111111111111}\DYTEST",
        r"\\?\C:DYTEST",
    ] {
        assert_eq!(policy_home_spelling(value), None);
    }
}

#[test]
fn dot_nul_and_native_bounds_refuse_without_normalizing_the_input() {
    for value in [
        r"C:\DYTEST\.\OneDrive",
        r"C:\DYTEST\..\OneDrive",
        r"\\?\C:\DYTEST\.\OneDrive",
        "C:\\DYTEST\\bad\0home",
    ] {
        assert_eq!(policy_home_spelling(value), None);
    }
    let too_long = format!("C:\\{}", "x".repeat(4097));
    assert_eq!(policy_home_spelling(&too_long), None);
    let too_many_native_units = format!("C:\\{}", "😀".repeat(2048));
    assert_eq!(policy_home_spelling(&too_many_native_units), None);
    let too_deep = format!("C:\\{}", vec!["DYTEST"; 65].join("\\"));
    assert_eq!(policy_home_spelling(&too_deep), None);
}
