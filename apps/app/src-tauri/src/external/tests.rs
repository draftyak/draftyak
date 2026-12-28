use super::{
    AddressError, Destination, MAX_ADDRESS, MAX_PAGE_ADDRESS, MailLink, Purpose, UNSAFE_SIGNS,
};
use crate::admin::extensions::WebAddress;

const MESSAGE: &str = "01JGDYTEST0000000000000001";
const CONSENT: &str = "https://accounts.google.com/o/oauth2/v2/auth?client_id=DYTEST&state=DYTEST";

#[test]
fn only_an_absolute_web_address_without_a_sign_in_becomes_a_destination() {
    let long_label = format!("https://{}.example/", "a".repeat(64));
    let long_name = format!("https://{}example/", "a.".repeat(130));
    let too_long = format!("https://a.example/{}", "a".repeat(MAX_ADDRESS));
    let grows_too_long = format!("https://a.example/{}", "\u{e9}".repeat(2_000));
    for (address, error) in [
        ("", AddressError::Invalid),
        ("javascript:alert(1)", AddressError::Invalid),
        ("java\nscript:alert(1)", AddressError::Invalid),
        ("data:text/html,<script>1</script>", AddressError::Invalid),
        ("file:///etc/passwd", AddressError::Invalid),
        (r"\\server\share\a.exe", AddressError::Invalid),
        ("mailto:owner@example.test", AddressError::Invalid),
        ("draftyak://approve?id=1", AddressError::Invalid),
        ("ipc://localhost/approve", AddressError::Invalid),
        ("ms-settings:about", AddressError::Invalid),
        ("ftp://a.example/", AddressError::Invalid),
        ("/settings", AddressError::Invalid),
        ("//evil.example/a", AddressError::Invalid),
        ("a.example", AddressError::Invalid),
        ("--flag https://a.example/", AddressError::Invalid),
        (" https://a.example/", AddressError::Invalid),
        ("https:a.example", AddressError::Invalid),
        ("https:/a.example", AddressError::Invalid),
        (r"https:\\a.example", AddressError::Invalid),
        ("https://", AddressError::Invalid),
        ("https:///", AddressError::Invalid),
        ("https://?a", AddressError::Invalid),
        ("https://a b.example/", AddressError::Invalid),
        ("https://a%00.example/", AddressError::Invalid),
        ("https://a..example/", AddressError::Invalid),
        ("https://./", AddressError::Invalid),
        ("https://*.example/", AddressError::Invalid),
        ("https://a\".example/", AddressError::Invalid),
        ("https://a'b.example/", AddressError::Invalid),
        ("https://$(a).example/", AddressError::Invalid),
        ("https://xn--a.example/", AddressError::Invalid),
        ("https://1.2.3.256/", AddressError::Invalid),
        ("https://[::1/", AddressError::Invalid),
        ("https://a.example:99999/", AddressError::Invalid),
        ("https://bank.exam\nple/", AddressError::Invalid),
        ("https://a.example/\t", AddressError::Invalid),
        ("https://a.example/\u{85}", AddressError::Invalid),
        (
            r"https://bank.example\@evil.example/",
            AddressError::Invalid,
        ),
        ("https://bank.example@evil.example/", AddressError::SignIn),
        ("https://:secret@evil.example/", AddressError::SignIn),
        ("https:///owner:secret@evil.example/", AddressError::SignIn),
        (&long_label, AddressError::Invalid),
        (&long_name, AddressError::Invalid),
        (&too_long, AddressError::TooLong),
        (&grows_too_long, AddressError::TooLong),
    ] {
        assert_eq!(Destination::link(address), Err(error), "{address:?}");
    }
}

#[test]
fn the_shown_address_is_normalized_and_stays_one_argument_everywhere() {
    for (address, normalized) in [
        ("https://a.example", "https://a.example/"),
        ("HTTPS://A.Example:443/b", "https://a.example/b"),
        ("http://a.example.:80/", "http://a.example./"),
        ("https://a.example/b/../c?", "https://a.example/c?"),
        (
            "https://B\u{fc}cher.example/",
            "https://xn--bcher-kva.example/",
        ),
        (
            "https://a.example/b c\u{202e}?d=\"e\" --flag|f<g>#h`i{j}^",
            "https://a.example/b%20c%E2%80%AE?d=%22e%22%20--flag%7Cf%3Cg%3E#h%60i%7Bj%7D%5E",
        ),
        (
            "https://a.example/%22;calc&whoami'$(id)%PATH%?b='c'",
            "https://a.example/%22;calc&whoami'$(id)%PATH%?b=%27c%27",
        ),
    ] {
        let destination = Destination::link(address).unwrap();
        assert_eq!(destination.address(), normalized, "{address:?}");
        assert!(
            destination
                .address()
                .chars()
                .all(|ch| ch.is_ascii_graphic() && !UNSAFE_SIGNS.contains(ch))
        );
        assert_eq!(
            Destination::link(destination.address()).unwrap(),
            destination
        );
        assert_eq!(format!("{destination:?}"), "Destination([redacted])");
    }
    let longest = format!("https://a.example/{}", "a".repeat(MAX_ADDRESS - 18));
    assert_eq!(Destination::link(&longest).unwrap().address(), longest);
}

#[test]
fn a_modules_page_may_be_longer_than_a_link_and_is_written_the_same_way() {
    let page = |address: &str| Destination::page(&WebAddress::new(address).unwrap());
    let filled = |length: usize, end: &str| {
        let start = "https://a.example/?";
        start.to_owned() + &"a".repeat(length - start.len() - end.len()) + end
    };
    let longest = filled(MAX_PAGE_ADDRESS, "");
    let shown = page(&longest).unwrap();
    assert_eq!((shown.address(), shown.purpose()), (&*longest, None));
    assert_eq!(Destination::link(&longest), Err(AddressError::TooLong));
    // Its last sign takes three characters once it is encoded.
    let grows = filled(MAX_PAGE_ADDRESS, "|");
    assert_eq!(page(&grows), Err(AddressError::TooLong));
    let encoded = page("https://a.example/?b={c}|`d`^e").unwrap();
    assert_eq!(
        encoded.address(),
        "https://a.example/?b=%7Bc%7D%7C%60d%60%5Ee"
    );
}

#[test]
fn an_own_destination_is_encrypted_and_on_exactly_a_listed_host() {
    let own = |address: &str| Destination::own(Purpose::GoogleSignIn, address);
    let consent = own(CONSENT).unwrap();
    assert_eq!(consent.address(), CONSENT);
    assert_eq!(consent.purpose(), Some(Purpose::GoogleSignIn));
    assert_eq!(Destination::link(CONSENT).unwrap().purpose(), None);
    for (address, error) in [
        (
            "http://accounts.google.com/o/oauth2/v2/auth",
            AddressError::OtherHost,
        ),
        ("https://accounts.google.com:8443/", AddressError::OtherHost),
        ("https://accounts.google.com./", AddressError::OtherHost),
        (
            "https://accounts.google.com.evil.example/",
            AddressError::OtherHost,
        ),
        (
            "https://evil.example/accounts.google.com",
            AddressError::OtherHost,
        ),
        ("https://google.com/", AddressError::OtherHost),
        ("https://my.accounts.google.com/", AddressError::OtherHost),
        (
            "https://\u{430}ccounts.google.com/",
            AddressError::OtherHost,
        ),
        (
            "https://accounts.google.com@evil.example/",
            AddressError::SignIn,
        ),
        ("accounts.google.com", AddressError::Invalid),
    ] {
        assert_eq!(own(address), Err(error), "{address}");
    }
}

#[test]
fn every_refusal_has_its_own_code() {
    let codes = [
        AddressError::Invalid.code(),
        AddressError::SignIn.code(),
        AddressError::TooLong.code(),
        AddressError::OtherHost.code(),
        MailLink::INVALID,
        MailLink::UNKNOWN,
        MailLink::OTHER_HOST,
    ];
    for (at, code) in codes.iter().enumerate() {
        assert!(code.starts_with("EXTERNAL_") && !codes[..at].contains(code));
    }
}

#[test]
fn the_page_names_a_link_and_never_an_address() {
    let link = |message: &str, link, host: &str| MailLink::new(message.into(), link, host.into());
    for host in ["a.example", "xn--bcher-kva.example", "192.0.2.1", "[::1]"] {
        let named = link(MESSAGE, 2, host).unwrap();
        assert_eq!((named.message(), named.link()), (MESSAGE, 2));
    }
    for (message, number, host) in [
        ("", 1, "a.example"),
        ("01JGDYTEST000000000000000", 1, "a.example"),
        ("01JGDYTEST00000000000000011", 1, "a.example"),
        ("81JGDYTEST0000000000000001", 1, "a.example"),
        ("01jgdytest0000000000000001", 1, "a.example"),
        ("01JGDYTEST000000000000000U", 1, "a.example"),
        ("../../JGDYTEST000000000001", 1, "a.example"),
        (MESSAGE, 0, "a.example"),
        (MESSAGE, 1, ""),
        (MESSAGE, 1, "A.example"),
        (MESSAGE, 1, "a.example/path"),
        (MESSAGE, 1, "a.example:8443"),
        (MESSAGE, 1, "owner@a.example"),
        (MESSAGE, 1, "https://a.example/"),
        (MESSAGE, 1, "b\u{fc}cher.example"),
        (MESSAGE, 1, "a.example\n"),
    ] {
        assert_eq!(
            link(message, number, host),
            Err(MailLink::INVALID),
            "{message:?} {number} {host:?}"
        );
    }
}

#[test]
fn a_link_that_leads_to_another_host_than_the_shown_one_is_refused() {
    let link = MailLink::new(MESSAGE.into(), 1, "bank.example".into()).unwrap();
    let destination = link.destination("https://Bank.example/login").unwrap();
    assert_eq!(destination.address(), "https://bank.example/login");
    assert_eq!(destination.purpose(), None);
    for (address, code) in [
        ("https://evil.example/bank.example", MailLink::OTHER_HOST),
        ("https://bank.example.evil.example/", MailLink::OTHER_HOST),
        ("https://bank.example./", MailLink::OTHER_HOST),
        (
            "https://bank.example@evil.example/",
            "EXTERNAL_ADDRESS_SIGN_IN",
        ),
        ("javascript:alert(1)", "EXTERNAL_ADDRESS_INVALID"),
    ] {
        assert_eq!(link.destination(address), Err(code), "{address}");
    }
}
