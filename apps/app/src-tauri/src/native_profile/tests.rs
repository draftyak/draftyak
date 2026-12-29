use super::*;
use crate::instance::PairingLink;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc;

static SEQUENCE: AtomicU32 = AtomicU32::new(0);
const IDENTIFIER: &str = "com.draftyak.client";
const SOON: Duration = Duration::from_millis(600);
const PATIENCE: Duration = Duration::from_secs(20);

pub(crate) struct Folder(PathBuf);

impl Folder {
    // Temporary folders are often writable by other accounts, which the profile check refuses. The
    // home folder is also short enough for the path of the socket.
    pub(crate) fn new(name: &str) -> Self {
        let base = match std::env::var_os("LOCALAPPDATA").filter(|_| cfg!(windows)) {
            Some(local) => PathBuf::from(local),
            None => std::env::home_dir().expect("home folder of the user"),
        };
        let real = fs::canonicalize(base).expect("resolve the base folder");
        let real = real.to_str().expect("a Unicode base folder");
        Self(
            Path::new(real.strip_prefix(r"\\?\").unwrap_or(real)).join(format!(
                "DYTEST-claim-{}-{}{name}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            )),
        )
    }

    pub(crate) fn claim(
        &self,
        request: &LaunchRequest,
        within: Duration,
    ) -> Result<ProfileClaim, &'static str> {
        claim(&self.0.join("draftyak"), IDENTIFIER, request, within).map_err(ProfileRefusal::code)
    }

    pub(crate) fn close(&self, within: Duration) -> Result<(), &'static str> {
        close(&self.0.join("draftyak"), IDENTIFIER, within).map_err(ProfileRefusal::code)
    }

    pub(crate) fn hold(&self) -> NativeProfileOwner {
        match self.claim(&LaunchRequest::Show, SOON) {
            Ok(ProfileClaim::Held(owner)) => *owner,
            other => panic!("the profile should be free: {other:?}"),
        }
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        if self.0.exists() {
            fs::remove_dir_all(&self.0).expect("remove the test folder");
        }
    }
}

fn link() -> LaunchRequest {
    let link = PairingLink::parse("draftyak://pair#draftyak-pair:v1:RFlURVNU");
    LaunchRequest::Pair(link.expect("a valid link"))
}

#[test]
fn a_second_start_passes_its_link_on_and_takes_no_profile() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    let (seen, requests) = mpsc::channel();
    let address = owner.instance_address().expect("address of the owner");
    let listener = address
        .listen(move |message| {
            let request = LaunchRequest::decode(message);
            let known = request.is_ok();
            seen.send(request).expect("report the request");
            known
        })
        .expect("listen for further starts");
    let claimed = folder.claim(&link(), PATIENCE).expect("forward the link");
    assert!(matches!(claimed, ProfileClaim::Forwarded));
    match requests.recv().expect("one request") {
        Ok(LaunchRequest::Pair(link)) => assert_eq!(link.code(), "draftyak-pair:v1:RFlURVNU"),
        other => panic!("not the link: {other:?}"),
    }
    drop(listener);
    owner.dispose().expect("release the profile");
}

#[test]
fn a_refused_request_or_a_silent_owner_is_reported() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    let silent = folder.claim(&LaunchRequest::Show, SOON);
    assert_eq!(
        silent.expect_err("nobody listens"),
        "DESKTOP_PROFILE_IN_USE"
    );
    let address = owner.instance_address().expect("address of the owner");
    let listener = address
        .listen(|_| false)
        .expect("listen for further starts");
    let refused = folder.claim(&LaunchRequest::Show, PATIENCE);
    assert_eq!(refused.expect_err("refused"), "DESKTOP_REQUEST_REFUSED");
    drop(listener);
    owner.dispose().expect("release the profile");
}

#[test]
fn a_start_during_a_quit_takes_the_profile_afterwards() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    let quitting = thread::spawn(move || {
        thread::sleep(SOON);
        owner.dispose().expect("release the profile");
    });
    match folder.claim(&LaunchRequest::Show, PATIENCE) {
        Ok(ProfileClaim::Held(mut owner)) => owner.dispose().expect("release it again"),
        other => panic!("the profile should have become free: {other:?}"),
    }
    quitting.join().expect("the first app quits");
}

#[test]
fn closing_a_profile_that_no_app_holds_succeeds_and_never_creates_it() {
    let folder = Folder::new("");
    assert_eq!(folder.close(SOON), Ok(()));
    assert!(!folder.0.exists());
    folder.hold().dispose().expect("release the profile");
    assert_eq!(folder.close(SOON), Ok(()));
}

#[test]
fn closing_waits_until_the_running_app_has_let_go() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    let (seen, requests) = mpsc::channel();
    let address = owner.instance_address().expect("address of the owner");
    let listener = address
        .listen(move |message| {
            let close = matches!(LaunchRequest::decode(message), Ok(LaunchRequest::Close));
            seen.send(close).expect("report the request");
            true
        })
        .expect("listen for further starts");
    let quitting = thread::spawn(move || {
        // It goes on asking while the app still listens.
        assert_eq!([(); 2].map(|()| requests.recv()), [Ok(true); 2]);
        drop(listener);
        thread::sleep(SOON);
        let released = Instant::now();
        owner.dispose().expect("release the profile");
        released
    });
    assert_eq!(folder.close(PATIENCE), Ok(()));
    let closed = Instant::now();
    assert!(quitting.join().expect("the app quits") <= closed);
}

#[test]
fn an_app_that_does_not_close_is_reported() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    for (answer, code) in [
        (true, "DESKTOP_PROFILE_IN_USE"),
        (false, "DESKTOP_REQUEST_REFUSED"),
    ] {
        let address = owner.instance_address().expect("address of the owner");
        let listener = address
            .listen(move |_| answer)
            .expect("listen for further starts");
        assert_eq!(folder.close(SOON), Err(code));
        drop(listener);
    }
    assert_eq!(folder.close(SOON), Err("DESKTOP_PROFILE_IN_USE"));
    owner.dispose().expect("release the profile");
}

#[test]
fn two_profiles_are_held_side_by_side() {
    let folder = Folder::new("");
    let mut owner = folder.hold();
    let named = claim(
        &folder.0.join("draftyak-work"),
        "com.draftyak.client.work",
        &LaunchRequest::Show,
        SOON,
    );
    match named {
        Ok(ProfileClaim::Held(mut named)) => named.dispose().expect("release the named profile"),
        other => panic!("the named profile should be free: {other:?}"),
    }
    owner.dispose().expect("release the default profile");
}

#[test]
fn a_synced_folder_and_a_wrong_identifier_are_refused_with_fixed_codes() {
    let synced = Folder::new("-parent");
    let inside = Folder(synced.0.join("Dropbox"));
    let refused = inside.claim(&LaunchRequest::Show, SOON);
    assert_eq!(
        refused.expect_err("a synced folder"),
        "DESKTOP_PROFILE_SYNCED"
    );
    assert!(!synced.0.exists(), "a refused folder was created");
    let free = Folder::new("");
    let mismatch = claim(
        &free.0.join("draftyak-work"),
        IDENTIFIER,
        &LaunchRequest::Show,
        SOON,
    );
    assert_eq!(mismatch.err(), Some(ProfileRefusal::Unavailable));
    assert!(!free.0.exists());
}
