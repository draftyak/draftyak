use super::*;
use crate::profile::ProfileName;

const CODE: &str = "draftyak-pair:v1:RFlURVNU_-09";

fn launch(arguments: &[&str]) -> Result<Launch, LaunchRefused> {
    Launch::from_arguments(arguments.iter().map(OsString::from))
}

fn code(request: &LaunchRequest) -> Option<&str> {
    match request {
        LaunchRequest::Show => None,
        LaunchRequest::Pair(link) => Some(link.code()),
    }
}

#[test]
fn accepts_only_a_profile_and_a_link_in_this_order() {
    let link = format!("draftyak://pair#{CODE}");
    let link = link.as_str();
    let work = ProfileChoice::Named(ProfileName::new("work").expect("a valid name"));
    for (arguments, profile, expected) in [
        (vec![], &ProfileChoice::Default, None),
        (vec![link], &ProfileChoice::Default, Some(CODE)),
        (vec!["--profile", "work"], &work, None),
        (vec!["--profile", "work", link], &work, Some(CODE)),
    ] {
        let launch = launch(&arguments).expect("a known form");
        assert_eq!(&launch.profile, profile);
        assert_eq!(code(&launch.request), expected);
    }
    for arguments in [
        vec!["--profile"],
        vec!["--profile", "Work"],
        vec!["--profile", link],
        vec!["--profile", "work", "--profile", "home"],
        vec!["--profile=work"],
        vec!["--minimized"],
        vec!["", link],
        vec![link, link],
        vec![link, "--profile", "work"],
        vec!["--profile", "work", link, link],
        vec!["--profile", "work", link, "extra"],
        vec!["--profile", "work", "extra", link],
    ] {
        assert!(launch(&arguments).is_err(), "{arguments:?}");
    }
}

#[test]
fn reads_no_more_arguments_than_it_can_accept() {
    let mut read = 0;
    let endless = std::iter::repeat_with(|| {
        read += 1;
        OsString::from("--profile")
    });
    assert!(Launch::from_arguments(endless).is_err());
    assert_eq!(read, MAX_ARGUMENTS + 1);
}

#[test]
fn refuses_malformed_links() {
    let longest = format!(
        "{CODE_PREFIX}{}",
        "A".repeat(MAX_CODE_BYTES - CODE_PREFIX.len())
    );
    assert!(launch(&[&format!("draftyak://pair#{longest}")]).is_ok());
    for link in [
        "draftyak:".to_owned(),
        "draftyak://pair".into(),
        "draftyak://pair#".into(),
        format!("draftyak://pair#{CODE_PREFIX}"),
        format!("draftyak://pair#{longest}A"),
        format!("draftyak://pair#{CODE}="),
        format!("draftyak://pair#{CODE}%20"),
        format!("draftyak://pair#{CODE} --profile"),
        format!("draftyak://pair#{CODE}#{CODE}"),
        format!("draftyak://pair/#{CODE}"),
        format!("draftyak://pair?x#{CODE}"),
        format!("draftyak://PAIR#{CODE}"),
        format!("draftyak://approve#{CODE}"),
        format!("draftyak://user@pair#{CODE}"),
        format!("DRAFTYAK://pair#{CODE}"),
        format!(" draftyak://pair#{CODE}"),
        "draftyak://pair#draftyak-pair:v2:RFlURVNU".into(),
        "draftyak://pair#RFlURVNU".into(),
        "https://example.invalid/pair".into(),
        CODE.into(),
    ] {
        assert!(launch(&[&link]).is_err(), "{link}");
        assert!(PairingLink::parse(&link).is_err(), "{link}");
    }
}

#[cfg(unix)]
#[test]
fn refuses_a_link_that_is_not_unicode() {
    use std::os::unix::ffi::OsStringExt;

    let mut link = format!("draftyak://pair#{CODE}").into_bytes();
    link.push(0xff);
    assert!(Launch::from_arguments([OsString::from_vec(link)]).is_err());
}

#[test]
fn a_request_survives_the_way_to_the_running_app() {
    for request in [
        LaunchRequest::Show,
        LaunchRequest::Pair(PairingLink::from_code(CODE).expect("a valid code")),
    ] {
        let decoded = LaunchRequest::decode(&request.encode()).expect("its own message");
        assert_eq!(code(&decoded), code(&request));
    }
}

#[test]
fn refuses_malformed_messages() {
    let long = "A".repeat(MAX_CODE_BYTES);
    for message in [
        &b""[..],
        b"\x01",
        b"\x00\x00",
        b"\x02\x00",
        b"\x01\x00\x00",
        b"\x01\x02",
        b"\x01\x01",
        b"\x01\x01draftyak-pair:v1:",
        b"\x01\x01draftyak-pair:v1:DY\xff",
        b"\x01\x01draftyak://pair#draftyak-pair:v1:RFlURVNU",
        &[b"\x01\x01draftyak-pair:v1:", long.as_bytes()].concat(),
    ] {
        assert!(LaunchRequest::decode(message).is_err(), "{message:?}");
    }
}

#[test]
fn a_pairing_code_is_never_shown_by_debug_output() {
    let launch = launch(&[&format!("draftyak://pair#{CODE}")]).expect("a valid link");
    let shown = format!("{launch:?} {:?}", self::launch(&["draftyak://pair#secret"]));
    assert!(
        !shown.contains("RFlURVNU") && !shown.contains("secret"),
        "{shown}"
    );
}

#[test]
fn the_newest_link_wins_and_is_taken_once() {
    let pending = PendingLink::default();
    assert!(pending.take().is_none());
    for code in ["draftyak-pair:v1:Zmlyc3Q", CODE] {
        pending.put(PairingLink::from_code(code).expect("a valid code"));
    }
    assert_eq!(pending.take().expect("the link").code(), CODE);
    assert!(pending.take().is_none());
}
