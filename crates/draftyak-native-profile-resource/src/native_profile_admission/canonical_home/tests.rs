#![cfg(test)]

use super::{
    Backend, CanonicalHomeError, UserBinding, close_lookup_tokens, observe_with,
    original_user_matches,
};
use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::rc::Rc;

const ORIGINAL_USER: u64 = 17;
const OTHER_USER: u64 = 23;

#[derive(Debug, PartialEq, Eq)]
enum SyntheticCleanupFailure {
    CloseUncertain,
}

#[derive(PartialEq, Eq)]
struct SyntheticUser(u64);

#[derive(PartialEq, Eq)]
enum Call {
    CurrentUser,
    HomeFor(u64),
    CanonicalDirectory,
    Finish,
}

struct ScriptedBackend {
    user: Option<u64>,
    home: Option<PathBuf>,
    canonical: Option<PathBuf>,
    user_after_home: Option<Option<u64>>,
    user_after_canonical: Option<Option<u64>>,
    calls: Vec<Call>,
    canonical_inputs: Vec<PathBuf>,
    canonical_users: Vec<u64>,
    finish_fails: bool,
}

impl Backend for ScriptedBackend {
    type User = SyntheticUser;
    type Failure = SyntheticCleanupFailure;

    fn user_binding(user: &Self::User) -> UserBinding {
        UserBinding::Unix(u32::try_from(user.0).expect("bounded synthetic UID"))
    }

    fn current_user(&mut self) -> Option<Self::User> {
        self.calls.push(Call::CurrentUser);
        self.user.map(SyntheticUser)
    }

    fn home_for_user(&mut self, user: &Self::User) -> Option<PathBuf> {
        self.calls.push(Call::HomeFor(user.0));
        if let Some(next) = self.user_after_home {
            self.user = next;
        }
        self.home.clone()
    }

    fn canonical_directory(&mut self, original: &Self::User, path: &Path) -> Option<PathBuf> {
        self.calls.push(Call::CanonicalDirectory);
        self.canonical_users.push(original.0);
        self.canonical_inputs.push(path.to_path_buf());
        if let Some(next) = self.user_after_canonical {
            self.user = next;
        }
        self.canonical.clone()
    }

    fn finish(&mut self) -> Result<(), Self::Failure> {
        self.calls.push(Call::Finish);
        if self.finish_fails {
            Err(SyntheticCleanupFailure::CloseUncertain)
        } else {
            Ok(())
        }
    }
}

fn absolute(component: &str) -> PathBuf {
    #[cfg(windows)]
    let prefix = r"X:\canonical-home-pure-tests\";
    #[cfg(not(windows))]
    let prefix = "/canonical-home-pure-tests/";
    PathBuf::from(format!("{prefix}{component}"))
}

fn stable() -> ScriptedBackend {
    ScriptedBackend {
        user: Some(ORIGINAL_USER),
        home: Some(absolute("home-spelling")),
        canonical: Some(absolute("Box")),
        user_after_home: None,
        user_after_canonical: None,
        calls: Vec::new(),
        canonical_inputs: Vec::new(),
        canonical_users: Vec::new(),
        finish_fails: false,
    }
}

fn assert_original_user_and_order(backend: &ScriptedBackend) {
    assert!(backend.calls.first() == Some(&Call::CurrentUser));
    let home = backend
        .calls
        .iter()
        .position(|call| *call == Call::HomeFor(ORIGINAL_USER))
        .expect("original synthetic user must reach home lookup");
    assert!(backend.calls.iter().all(|call| match call {
        Call::HomeFor(user) => *user == ORIGINAL_USER,
        _ => true,
    }));
    let canonical = backend
        .calls
        .iter()
        .position(|call| *call == Call::CanonicalDirectory)
        .expect("canonical directory observation must occur");
    assert!(home < canonical);
    assert!(backend.calls[canonical + 1..].contains(&Call::CurrentUser));
    assert_finished_once(backend);
}

fn assert_no_canonicalization(backend: &ScriptedBackend) {
    assert!(backend.canonical_inputs.is_empty());
    assert!(!backend.calls.contains(&Call::CanonicalDirectory));
    assert_finished_once(backend);
}

fn utf16_absolute(units: usize, astral: bool) -> PathBuf {
    #[cfg(windows)]
    let prefix = r"X:\";
    #[cfg(not(windows))]
    let prefix = "/";
    let prefix_units = prefix.encode_utf16().count();
    assert!(units >= prefix_units);
    let remaining = units - prefix_units;
    let tail = if astral {
        format!(
            "{}{}",
            "x".repeat(remaining % 2),
            "\u{1f4a5}".repeat(remaining / 2)
        )
    } else {
        "x".repeat(remaining)
    };
    let value = PathBuf::from(format!("{prefix}{tail}"));
    assert!(value.is_absolute());
    assert!(
        value
            .to_str()
            .expect("synthetic Unicode path")
            .encode_utf16()
            .count()
            == units
    );
    value
}

#[cfg(unix)]
fn non_unicode_absolute() -> PathBuf {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    PathBuf::from(OsString::from_vec(
        b"/canonical-home-pure-tests/\xff".to_vec(),
    ))
}

#[cfg(windows)]
fn non_unicode_absolute() -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    let mut units: Vec<u16> = r"X:\canonical-home-pure-tests\".encode_utf16().collect();
    units.push(0xd800);
    PathBuf::from(OsString::from_wide(&units))
}

#[test]
fn stable_user_observation_returns_canonical_data_not_the_home_spelling() {
    let mut backend = stable();
    let spelling = backend.home.clone().expect("synthetic home");
    let canonical = backend.canonical.clone().expect("synthetic directory");
    assert!(spelling != canonical);
    let observed = observe_with(&mut backend)
        .expect("synthetic lookup cleanup must succeed")
        .expect("stable synthetic observation");
    assert!(observed.as_str() == canonical.to_str().expect("synthetic Unicode path"));
    assert!(observed.as_str() != spelling.to_str().expect("synthetic Unicode spelling"));
    assert!(backend.canonical_inputs == vec![spelling]);
    assert_original_user_and_order(&backend);
}

#[test]
fn missing_initial_user_refuses_without_home_lookup_or_canonicalization() {
    let mut backend = stable();
    backend.user = None;
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert!(
        backend
            .calls
            .iter()
            .all(|call| matches!(call, Call::CurrentUser | Call::Finish))
    );
    assert_finished_once(&backend);
    assert_no_canonicalization(&backend);
}

#[test]
fn unavailable_user_home_has_no_fallback_to_ambient_environment() {
    let mut backend = stable();
    backend.home = None;
    assert!(backend.canonical.is_some());
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert!(backend.calls.contains(&Call::HomeFor(ORIGINAL_USER)));
    assert_no_canonicalization(&backend);
}

#[test]
fn unavailable_canonical_directory_refuses_instead_of_using_the_original_spelling() {
    let mut backend = stable();
    let spelling = backend.home.clone().expect("synthetic home");
    backend.canonical = None;
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert!(backend.canonical_inputs == vec![spelling]);
}

#[test]
fn a_user_change_during_home_lookup_cannot_publish_canonical_data() {
    let mut backend = stable();
    backend.user_after_home = Some(Some(OTHER_USER));
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert_original_user_and_order(&backend);
}

#[test]
fn final_user_is_checked_after_canonicalization_can_change_the_user() {
    let mut backend = stable();
    backend.user_after_canonical = Some(Some(OTHER_USER));
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert_original_user_and_order(&backend);
}

#[test]
fn final_user_unavailability_after_canonicalization_refuses() {
    let mut backend = stable();
    backend.user_after_canonical = Some(None);
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert_original_user_and_order(&backend);
}

#[test]
fn empty_and_relative_home_spellings_refuse_before_canonicalization() {
    for spelling in [PathBuf::new(), PathBuf::from("relative-home")] {
        let mut backend = stable();
        backend.home = Some(spelling);
        assert!(
            observe_with(&mut backend)
                .expect("synthetic lookup cleanup must succeed")
                .is_none()
        );
        assert_no_canonicalization(&backend);
    }
}

#[cfg(windows)]
#[test]
fn drive_relative_windows_home_spelling_refuses_before_canonicalization() {
    let mut backend = stable();
    backend.home = Some(PathBuf::from(r"X:drive-relative-home"));
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert_no_canonicalization(&backend);
}

#[test]
fn nul_in_an_absolute_home_spelling_refuses_before_canonicalization() {
    let mut backend = stable();
    backend.home = Some(absolute("invalid\0home"));
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert_no_canonicalization(&backend);
}

#[cfg(any(unix, windows))]
#[test]
fn non_unicode_home_spelling_is_not_lossily_converted() {
    let mut backend = stable();
    let spelling = non_unicode_absolute();
    assert!(spelling.is_absolute());
    assert!(spelling.to_str().is_none());
    backend.home = Some(spelling);
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert_no_canonicalization(&backend);
}

#[test]
fn home_spelling_uses_the_4096_utf16_unit_bound_including_astral_characters() {
    for astral in [false, true] {
        let mut accepted = stable();
        let spelling = utf16_absolute(4096, astral);
        accepted.home = Some(spelling.clone());
        assert!(
            observe_with(&mut accepted)
                .expect("synthetic lookup cleanup must succeed")
                .is_some()
        );
        assert!(accepted.canonical_inputs == vec![spelling]);
        assert_original_user_and_order(&accepted);
        let mut refused = stable();
        refused.home = Some(utf16_absolute(4097, astral));
        assert!(
            observe_with(&mut refused)
                .expect("synthetic lookup cleanup must succeed")
                .is_none()
        );
        assert_no_canonicalization(&refused);
    }
}

#[test]
fn invalid_canonical_results_cannot_fall_back_to_a_valid_home_spelling() {
    for canonical in [
        PathBuf::new(),
        PathBuf::from("relative-canonical"),
        absolute("invalid\0canonical"),
    ] {
        let mut backend = stable();
        backend.canonical = Some(canonical);
        assert!(
            observe_with(&mut backend)
                .expect("synthetic lookup cleanup must succeed")
                .is_none()
        );
        assert!(backend.canonical_inputs.len() == 1);
    }
}

#[cfg(any(unix, windows))]
#[test]
fn non_unicode_canonical_result_is_not_lossily_converted() {
    let mut backend = stable();
    let canonical = non_unicode_absolute();
    assert!(canonical.is_absolute());
    assert!(canonical.to_str().is_none());
    backend.canonical = Some(canonical);
    assert!(
        observe_with(&mut backend)
            .expect("synthetic lookup cleanup must succeed")
            .is_none()
    );
    assert!(backend.canonical_inputs.len() == 1);
}

#[test]
fn canonical_result_uses_the_4096_utf16_unit_bound_including_astral_characters() {
    for astral in [false, true] {
        let mut accepted = stable();
        let canonical = utf16_absolute(4096, astral);
        accepted.canonical = Some(canonical.clone());
        let observed = observe_with(&mut accepted)
            .expect("synthetic lookup cleanup must succeed")
            .expect("bounded canonical observation");
        assert!(observed.as_str() == canonical.to_str().expect("synthetic Unicode path"));
        assert_original_user_and_order(&accepted);
        let mut refused = stable();
        refused.canonical = Some(utf16_absolute(4097, astral));
        assert!(
            observe_with(&mut refused)
                .expect("synthetic lookup cleanup must succeed")
                .is_none()
        );
        assert!(refused.canonical_inputs.len() == 1);
    }
}

#[test]
fn retained_canonical_home_is_bound_to_the_original_observed_unix_user() {
    let mut backend = stable();
    backend.user = Some(OTHER_USER);
    backend.home = Some(absolute("home-B-spelling"));
    backend.canonical = Some(absolute("home-B-canonical"));
    let expected = backend.canonical.clone().expect("synthetic home B");
    let observed = observe_with(&mut backend)
        .expect("synthetic lookup cleanup must succeed")
        .expect("stable synthetic user B");
    assert!(backend.calls.contains(&Call::HomeFor(OTHER_USER)));
    backend.user = Some(ORIGINAL_USER);
    assert!(backend.user == Some(ORIGINAL_USER));
    assert!(observed.for_unix_user(ORIGINAL_USER as u32).is_none());
    assert!(observed.for_unix_user(OTHER_USER as u32) == expected.to_str());
    assert!(observed.for_windows_user(&[23]).is_none());
}

#[derive(PartialEq, Eq)]
struct SyntheticWindowsUser(Vec<u8>);

struct WindowsBindingBackend {
    sid: Vec<u8>,
    home: PathBuf,
    canonical: PathBuf,
    home_user: Option<Vec<u8>>,
    canonical_user: Option<Vec<u8>>,
    finish_calls: usize,
}

impl Backend for WindowsBindingBackend {
    type User = SyntheticWindowsUser;
    type Failure = SyntheticCleanupFailure;

    fn user_binding(user: &Self::User) -> UserBinding {
        UserBinding::Windows(user.0.clone())
    }

    fn current_user(&mut self) -> Option<Self::User> {
        Some(SyntheticWindowsUser(self.sid.clone()))
    }

    fn home_for_user(&mut self, user: &Self::User) -> Option<PathBuf> {
        self.home_user = Some(user.0.clone());
        Some(self.home.clone())
    }

    fn canonical_directory(&mut self, original: &Self::User, path: &Path) -> Option<PathBuf> {
        assert!(path == self.home);
        self.canonical_user = Some(original.0.clone());
        Some(self.canonical.clone())
    }

    fn finish(&mut self) -> Result<(), Self::Failure> {
        self.finish_calls += 1;
        Ok(())
    }
}

#[test]
fn retained_canonical_home_requires_the_same_windows_sid_bytes_and_binding_kind() {
    let original_sid = vec![1, 5, 21, 23];
    let other_sid = vec![1, 5, 21, 17];
    let mut backend = WindowsBindingBackend {
        sid: original_sid.clone(),
        home: absolute("windows-binding-home-spelling"),
        canonical: absolute("windows-binding-canonical"),
        home_user: None,
        canonical_user: None,
        finish_calls: 0,
    };
    let expected = backend.canonical.clone();
    let observed = observe_with(&mut backend)
        .expect("synthetic lookup cleanup must succeed")
        .expect("stable synthetic SID observation");
    assert!(backend.home_user.as_ref() == Some(&original_sid));
    assert!(backend.canonical_user.as_ref() == Some(&original_sid));
    assert!(backend.finish_calls == 1);
    backend.sid = other_sid.clone();
    assert!(observed.for_windows_user(&other_sid).is_none());
    assert!(
        observed
            .for_windows_user(&original_sid[..original_sid.len() - 1])
            .is_none()
    );
    assert!(observed.for_windows_user(&original_sid) == expected.to_str());
    assert!(observed.for_unix_user(23).is_none());
}

fn assert_finished_once(backend: &ScriptedBackend) {
    assert!(backend.calls.last() == Some(&Call::Finish));
    assert!(
        backend
            .calls
            .iter()
            .filter(|call| **call == Call::Finish)
            .count()
            == 1
    );
}

#[test]
fn original_user_brackets_require_both_observations_to_match_the_original() {
    let original = SyntheticUser(ORIGINAL_USER);
    let before_original = SyntheticUser(ORIGINAL_USER);
    let after_original = SyntheticUser(ORIGINAL_USER);
    let before_other = SyntheticUser(OTHER_USER);
    let after_other = SyntheticUser(OTHER_USER);
    assert!(original_user_matches(
        &original,
        &before_original,
        &after_original
    ));
    assert!(!original_user_matches(
        &original,
        &before_other,
        &after_original
    ));
    assert!(!original_user_matches(
        &original,
        &before_original,
        &after_other
    ));
    assert!(!original_user_matches(
        &original,
        &before_other,
        &after_other
    ));
    let later_current_user = SyntheticUser(ORIGINAL_USER);
    assert!(later_current_user == original);
    assert!(!original_user_matches(
        &original,
        &before_other,
        &after_other
    ));
}

#[test]
fn canonicalization_receives_the_retained_original_user_even_after_lookup_changes_user() {
    let mut backend = stable();
    backend.user_after_home = Some(Some(OTHER_USER));
    assert!(
        observe_with(&mut backend)
            .expect("synthetic cleanup succeeds")
            .is_none()
    );
    assert!(backend.canonical_users == vec![ORIGINAL_USER]);
    assert_original_user_and_order(&backend);
    assert_finished_once(&backend);
}

#[test]
fn finish_runs_once_before_successful_canonical_data_is_returned() {
    let mut backend = stable();
    let observed = observe_with(&mut backend)
        .expect("synthetic cleanup succeeds")
        .expect("stable candidate");
    assert!(observed.for_unix_user(ORIGINAL_USER as u32).is_some());
    assert!(backend.canonical_users == vec![ORIGINAL_USER]);
    assert_finished_once(&backend);
}

#[test]
fn cleanup_failure_blocks_an_otherwise_successful_canonical_candidate() {
    let mut backend = stable();
    backend.finish_fails = true;
    assert!(matches!(
        observe_with(&mut backend),
        Err(SyntheticCleanupFailure::CloseUncertain)
    ));
    assert!(backend.canonical_inputs.len() == 1);
    assert_finished_once(&backend);
}

#[test]
fn cleanup_failure_is_returned_even_when_the_initial_user_is_unavailable() {
    let mut backend = stable();
    backend.user = None;
    backend.finish_fails = true;
    assert!(matches!(
        observe_with(&mut backend),
        Err(SyntheticCleanupFailure::CloseUncertain)
    ));
    assert_no_canonicalization(&backend);
    assert_finished_once(&backend);
}

#[test]
fn finish_runs_once_for_early_lookup_and_canonical_candidate_refusals() {
    for scenario in 0..8 {
        let mut backend = stable();
        match scenario {
            0 => backend.user = None,
            1 => backend.home = None,
            2 => backend.home = Some(PathBuf::from("relative-home")),
            3 => backend.home = Some(absolute("invalid\0home")),
            4 => backend.canonical = None,
            5 => backend.canonical = Some(PathBuf::from("relative-canonical")),
            6 => backend.user_after_canonical = Some(Some(OTHER_USER)),
            7 => backend.user_after_home = Some(Some(OTHER_USER)),
            _ => unreachable!(),
        }
        assert!(
            observe_with(&mut backend)
                .expect("synthetic cleanup succeeds")
                .is_none()
        );
        assert_finished_once(&backend);
    }
}

#[test]
fn cleanup_failure_is_returned_after_an_unavailable_canonical_directory() {
    let mut backend = stable();
    backend.canonical = None;
    backend.finish_fails = true;
    assert!(matches!(
        observe_with(&mut backend),
        Err(SyntheticCleanupFailure::CloseUncertain)
    ));
    assert!(backend.canonical_inputs.len() == 1);
    assert_finished_once(&backend);
}

struct SyntheticLookupToken {
    id: usize,
    identity: Rc<()>,
    drops: Rc<Cell<usize>>,
}

impl Drop for SyntheticLookupToken {
    fn drop(&mut self) {
        self.drops.set(self.drops.get() + 1);
    }
}

type Identities = Vec<Rc<()>>;
type DropCounts = Vec<Rc<Cell<usize>>>;

fn lookup_tokens(count: usize) -> (Vec<SyntheticLookupToken>, Identities, DropCounts) {
    let identities: Vec<_> = (0..count).map(|_| Rc::new(())).collect();
    let drops: Vec<_> = (0..count).map(|_| Rc::new(Cell::new(0))).collect();
    let tokens = (0..count)
        .map(|id| SyntheticLookupToken {
            id,
            identity: Rc::clone(&identities[id]),
            drops: Rc::clone(&drops[id]),
        })
        .collect();
    (tokens, identities, drops)
}

#[test]
fn successful_lookup_closes_visit_and_drop_every_original_token_once() {
    let (tokens, identities, drops) = lookup_tokens(3);
    let mut attempts = vec![0; 3];
    let mut order = Vec::new();
    let result = close_lookup_tokens(tokens, |token| {
        assert!(Rc::ptr_eq(&token.identity, &identities[token.id]));
        attempts[token.id] += 1;
        order.push(token.id);
        true
    });
    assert!(result.is_ok());
    assert!(attempts == vec![1, 1, 1]);
    assert!(order == vec![0, 1, 2]);
    assert!(drops.iter().all(|count| count.get() == 1));
}

#[test]
fn mixed_lookup_close_failure_retains_originals_and_repeated_disposal_never_retries() {
    let (tokens, identities, drops) = lookup_tokens(4);
    let mut attempts = vec![0; 4];
    let mut order = Vec::new();
    let result = close_lookup_tokens(tokens, |token| {
        assert!(Rc::ptr_eq(&token.identity, &identities[token.id]));
        attempts[token.id] += 1;
        order.push(token.id);
        token.id % 2 == 0
    });
    assert!(attempts == vec![1, 1, 1, 1]);
    assert!(order == vec![0, 1, 2, 3]);
    assert!(drops.iter().map(|count| count.get()).collect::<Vec<_>>() == vec![1, 0, 1, 0]);
    {
        let Err(mut failure) = result else {
            panic!("synthetic mixed close must retain a failure");
        };
        for _ in 0..2 {
            assert!(matches!(
                failure.dispose(),
                Err(CanonicalHomeError::CloseUncertain)
            ));
        }
        assert!(drops.iter().map(|count| count.get()).collect::<Vec<_>>() == vec![1, 0, 1, 0]);
    }
    assert!(attempts == vec![1, 1, 1, 1]);
    assert!(drops.iter().map(|count| count.get()).collect::<Vec<_>>() == vec![1, 0, 1, 0]);
}

#[test]
fn dropping_an_undisposed_lookup_failure_neither_retries_nor_drops_failed_originals() {
    let (tokens, identities, drops) = lookup_tokens(2);
    let mut attempts = vec![0; 2];
    let result = close_lookup_tokens(tokens, |token| {
        assert!(Rc::ptr_eq(&token.identity, &identities[token.id]));
        attempts[token.id] += 1;
        false
    });
    {
        let Err(_failure) = result else {
            panic!("synthetic failed closes must be retained");
        };
        assert!(drops.iter().all(|count| count.get() == 0));
    }
    assert!(attempts == vec![1, 1]);
    assert!(drops.iter().all(|count| count.get() == 0));
}
