use super::{Warning, Warning::*, mixes_scripts};
use crate::external::Destination;

fn warnings(address: &str) -> Vec<Warning> {
    Destination::link(address).unwrap().site().warnings
}

// The page warns about the same addresses in the same way.
#[test]
fn a_host_that_can_mislead_is_named_for_what_it_is() {
    for (address, expected) in [
        ("https://www.Shop.Example/a?b=c#d", vec![]),
        ("http://a.example/", vec![NotEncrypted]),
        ("https://a.example:8443/", vec![Port(8443)]),
        ("http://a.example:443/", vec![Port(443), NotEncrypted]),
        ("https://203.0.113.9/", vec![Number]),
        ("https://0xcb.0x71.9/", vec![Number]),
        ("https://3405803785/", vec![Number]),
        ("https://[2001:db8::1]/", vec![Number]),
        (
            "http://127.1:4317/",
            vec![Number, Local, Port(4317), NotEncrypted],
        ),
        ("https://localhost/", vec![Local]),
        ("https://hub.localhost/", vec![Local]),
        ("https://printer.local./", vec![Local]),
        ("https://nas.home.arpa/", vec![Local]),
        ("https://notlocal.example/", vec![]),
        ("https://intranet/", vec![Local]),
        ("https://0.0.0.0/", vec![Number, Local]),
        ("https://10.1.2.3/", vec![Number, Local]),
        ("https://100.64.0.1/", vec![Number, Local]),
        ("https://100.128.0.1/", vec![Number]),
        ("https://169.254.1.1/", vec![Number, Local]),
        ("https://172.16.0.1/", vec![Number, Local]),
        ("https://172.32.0.1/", vec![Number]),
        ("https://192.168.0.1/", vec![Number, Local]),
        ("https://[::1]/", vec![Number, Local]),
        ("https://[::]/", vec![Number, Local]),
        ("https://[fd00::1]/", vec![Number, Local]),
        ("https://[fe80::1]/", vec![Number, Local]),
        ("https://[::ffff:127.0.0.1]/", vec![Number, Local]),
        ("https://[::ffff:172.16.0.9]/", vec![Number, Local]),
        ("https://[::ffff:8.8.8.8]/", vec![Number]),
        ("https://b\u{fc}cher.example/", vec![International]),
        ("https://пример.example/", vec![International]),
        ("https://東京タワーtv.example/", vec![International]),
        ("https://서울k.example/", vec![International]),
        (
            "https://p\u{430}ypal.example/",
            vec![MixedScripts, International],
        ),
        (
            "https://xn--pypal-4ve.example/",
            vec![MixedScripts, International],
        ),
        (
            "https://\u{3c9}\u{434}.example/",
            vec![MixedScripts, International],
        ),
        (
            "https://a\u{2c81}.example/",
            vec![MixedScripts, International],
        ),
    ] {
        assert_eq!(warnings(address), expected, "{address}");
    }
}

#[test]
fn a_name_is_shown_in_its_own_letters_only_when_nothing_in_it_imitates_a_sign() {
    for (address, ascii, own_letters) in [
        ("https://a.example/", "a.example", None),
        (
            "https://p\u{430}ypal.example/",
            "xn--pypal-4ve.example",
            Some("p\u{430}ypal.example"),
        ),
        (
            "https://xn--bcher-KVA.example/",
            "xn--bcher-kva.example",
            Some("b\u{fc}cher.example"),
        ),
        (
            "https://हिन्दी.example/",
            "xn--j2bd4cyah0f.example",
            Some("हिन्दी.example"),
        ),
        (
            "https://ノート.example/",
            "xn--fdkl2l.example",
            Some("ノート.example"),
        ),
    ] {
        let site = Destination::link(address).unwrap().site();
        assert_eq!(site.ascii, ascii);
        assert_eq!(site.own_letters.as_deref(), own_letters);
    }
    for name in [
        "bank.example\u{2044}login",
        "bank.example\u{2215}login",
        "bank.example\u{30ce}login",
        "bank.example\u{4e3f}login",
        "bank.example\u{2d0}443",
        "\u{1f512}bank",
        "\u{1f150}bank",
    ] {
        let site = Destination::link(&format!("https://{name}.evil.example/"))
            .unwrap()
            .site();
        assert!(site.ascii.is_ascii() && site.ascii.ends_with(".evil.example"));
        assert_eq!(site.own_letters, None, "{name}");
        assert_eq!(site.warnings, [International], "{name}");
    }
}

#[test]
fn only_scripts_that_ordinarily_share_a_name_may_mix() {
    for label in [
        "",
        "draftyak-24",
        "stra\u{df}e",
        "e\u{301}",
        "пример-24",
        "東京タワーtv",
        "ひらがな漢字カタカナabc",
        "ㄅㄆ漢字abc",
        "서울漢字k",
        "हिन्दी",
        "עברית",
        "ไทย",
    ] {
        assert!(!mixes_scripts(label), "{label}");
    }
    for label in [
        "p\u{430}ypal",
        "\u{3bf}k",
        "\u{3c9}\u{434}",
        "\u{501}raftyak",
        "a\u{2c81}",
        "서울ひらがな",
        "ㄅカ",
        "पব",
        "abcעברית",
        "\u{7c0}a",
        "\u{13a0}a",
    ] {
        assert!(mixes_scripts(label), "{label}");
    }
}

#[test]
fn each_warning_says_one_thing_in_plain_words() {
    let all = [
        MixedScripts,
        International,
        Number,
        Local,
        Port(8443),
        NotEncrypted,
    ]
    .map(Warning::text);
    for (at, text) in all.iter().enumerate() {
        assert!(text.ends_with('.') && !text.contains("  ") && !all[..at].contains(text));
    }
    assert_eq!(all[4], "This address uses an unusual port, 8443.");
}
