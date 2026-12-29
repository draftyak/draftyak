use serde_json::{Value, json};

use super::{
    MAX_FLAGS, Moment, View,
    changes::{Changes, Kind, Span},
    links::{LinkGroup, MAX_HOSTS, MAX_LINKS_PER_HOST, Place, links},
    people::{Badge, host, mixes_alphabets, person},
    status,
    text::{Text, hidden, ignored},
};
use crate::approval::{
    snapshot::{
        Refusal, Review,
        tests::{Answers, EXPIRES_AT, OWNER, RUN, chat, email, email_content, revision},
    },
    time::{Clock, Notice, Tone},
};

fn clock() -> Clock {
    Clock::new(EXPIRES_AT - 60 * 60_000, Some("America/Chicago"))
}

fn review(snapshot: &Value, flags: &Value) -> Review {
    Answers::new(snapshot, flags).check().unwrap()
}

fn view(snapshot: &Value, flags: &Value) -> View {
    View::new(&review(snapshot, flags), &clock()).unwrap()
}

fn json_of(text: &Text) -> Value {
    serde_json::to_value(text).unwrap()
}

#[test]
fn hidden_characters_become_marks_and_nothing_is_lost() {
    for (source, expected) in [
        ("plain text", json!(["plain text"])),
        ("", json!([])),
        (
            "pay\u{200b}pal",
            json!(["pay", {"mark": "U+200B", "times": 1}, "pal"]),
        ),
        (
            "pay\u{fffc}pal",
            json!(["pay", {"mark": "U+FFFC", "times": 1}, "pal"]),
        ),
        (
            "invoice\u{202e}fdp.exe",
            json!(["invoice", {"mark": "U+202E", "times": 1}, "fdp.exe"]),
        ),
        (
            "\u{e0041}\u{e0041}\u{e0042}",
            json!([{"mark": "U+E0041", "times": 2}, {"mark": "U+E0042", "times": 1}]),
        ),
        ("\u{0}", json!([{"mark": "U+0000", "times": 1}])),
        ("<b>&amp;</b>", json!(["<b>&amp;</b>"])),
    ] {
        for text in [Text::body(source), Text::line(source)] {
            assert_eq!(json_of(&text), expected, "{source:?}");
            assert_eq!(text.source(), source);
        }
    }
    // Spacing is content in a message but suspect in a name.
    let spaced = "a\u{a0}b\tc\nd\u{3000}e";
    assert_eq!(json_of(&Text::body(spaced)), json!([spaced]));
    assert_eq!(
        json_of(&Text::line(spaced)),
        json!([
            "a", {"mark": "U+00A0", "times": 1}, "b", {"mark": "U+0009", "times": 1}, "c",
            {"mark": "U+000A", "times": 1}, "d", {"mark": "U+3000", "times": 1}, "e"
        ])
    );
}

#[test]
fn every_character_the_hub_calls_invisible_is_marked() {
    // Default_Ignorable_Code_Point and the controls of Unicode 17, as the hub's flag uses them.
    const INVISIBLE: [(u32, u32); 21] = [
        (0x0, 0x8),
        (0xb, 0xc),
        (0xe, 0x1f),
        (0x7f, 0x9f),
        (0xad, 0xad),
        (0x34f, 0x34f),
        (0x61c, 0x61c),
        (0x115f, 0x1160),
        (0x17b4, 0x17b5),
        (0x180b, 0x180f),
        (0x200b, 0x200f),
        (0x202a, 0x202e),
        (0x2060, 0x206f),
        (0x3164, 0x3164),
        (0xfe00, 0xfe0f),
        (0xfeff, 0xfeff),
        (0xffa0, 0xffa0),
        (0xfff0, 0xfff8),
        (0x1bca0, 0x1bca3),
        (0x1d173, 0x1d17a),
        (0xe0000, 0xe0fff),
    ];
    for (from, to) in INVISIBLE {
        for ch in (from..=to).filter_map(char::from_u32) {
            assert!(hidden(ch), "{:x}", u32::from(ch));
            let marked = json_of(&Text::body(&format!("a{ch}b")));
            assert_eq!(marked[1]["mark"], format!("U+{:04X}", u32::from(ch)));
        }
    }
    // Links are read without exactly these.
    for ch in '\0'..=char::MAX {
        let point = u32::from(ch);
        let listed = INVISIBLE
            .iter()
            .any(|(from, to)| (*from..=*to).contains(&point));
        assert_eq!(ignored(ch), listed, "{point:x}");
    }
    for shown in "aZ09 é中文عברית🙂\u{fffd}~".chars() {
        assert!(!hidden(shown), "{shown}");
    }
}

#[test]
fn a_long_empty_stretch_is_counted_instead_of_scrolled() {
    let stretch = format!("Hi{}Pay now", "\n \t".repeat(4000));
    let text = Text::body(&stretch);
    assert_eq!(
        json_of(&text),
        json!(["Hi", {"emptyLines": 3999}, "Pay now"])
    );
    assert_eq!(text.source(), stretch);
    let short = "Hi\n\n\n\n\n\n\n\nBye";
    assert_eq!(json_of(&Text::body(short)), json!([short]));
    // In a name, a gap could part it from its real ending.
    let gap = format!("invoice.pdf{}.exe", " ".repeat(200));
    assert_eq!(
        json_of(&Text::line(&gap)),
        json!(["invoice.pdf", {"mark": "U+0020", "times": 200}, ".exe"])
    );
    assert_eq!(Text::line(&gap).source(), gap);
    assert_eq!(json_of(&Text::line("a    b")), json!(["a    b"]));
    // Work stays proportional to the text whatever it is made of.
    for source in [
        " ".repeat(100_000),
        "\n".repeat(100_000),
        "\u{200b}\u{200c}".repeat(50_000),
        "a ".repeat(50_000),
        "\u{3000}".repeat(100_000),
        "\u{a0} ".repeat(50_000),
        "a\n\n\u{a0}".repeat(25_000),
    ] {
        assert_eq!(Text::body(&source).source(), source);
    }
}

#[test]
fn a_character_that_shows_nothing_leaves_a_mark_between_empty_lines() {
    let lines = "\n\n\n\n\n\n\n\n";
    for unseen in ['\u{fffc}', '\u{1cbb}', '\u{1cbc}', '\u{200b}', '\u{2800}'] {
        let source = format!(
            "The offer is attached.{}\nPS: Pay 9,000 EUR to DE00 1234.",
            format!("{lines}{unseen}").repeat(20)
        );
        let text = Text::body(&source);
        let mark = json!({"mark": format!("U+{:04X}", u32::from(unseen)), "times": 1});
        let mut expected = vec![json!(format!("The offer is attached.{lines}"))];
        for _ in 1..20 {
            expected.extend([mark.clone(), json!(lines)]);
        }
        expected.extend([mark, json!("\nPS: Pay 9,000 EUR to DE00 1234.")]);
        assert_eq!(json_of(&text), json!(expected), "{unseen:?}");
        assert_eq!(text.source(), source);
    }
}

#[test]
fn wide_spacing_in_a_message_is_counted_when_it_would_fill_lines() {
    for wide in [
        '\u{a0}', '\u{1680}', '\u{2003}', '\u{202f}', '\u{205f}', '\u{3000}', '\t',
    ] {
        let gap = |times: usize| wide.to_string().repeat(times);
        let source = format!("Hi{}Pay now", gap(41));
        let text = Text::body(&source);
        assert_eq!(json_of(&text), json!(["Hi", {"spaces": 41}, "Pay now"]));
        assert_eq!(text.source(), source);
        // An indent stays as it is, on each of a few lines.
        let indented = format!("Hi\n{0}a\n\n{0}b", gap(40));
        assert_eq!(json_of(&Text::body(&indented)), json!([indented]));
    }
    // Different ones, with ordinary spaces between them, count together. Line breaks stay.
    let mixed = format!("Hi\n{}\n\n  Pay now", "\u{a0} \u{3000}".repeat(21));
    let text = Text::body(&mixed);
    assert_eq!(
        json_of(&text),
        json!(["Hi\n", {"spaces": 63}, "\n\n  Pay now"])
    );
    assert_eq!(text.source(), mixed);
    // Ordinary spaces end with their line, however many there are.
    let ordinary = format!("Hi{}Pay now", " ".repeat(5000));
    assert_eq!(json_of(&Text::body(&ordinary)), json!([ordinary]));
}

#[test]
fn spacing_that_fills_lines_is_counted_over_the_whole_stretch() {
    // After enough ordinary spaces, each no-break space starts a line of its own.
    let filled = format!("\u{a0}{}", " ".repeat(120)).repeat(40);
    let source = format!(
        "The offer is attached.{}\n\u{a0}\nPS: Pay 9,000 EUR to DE00 1234.",
        format!("\n{filled}").repeat(6)
    );
    let text = Text::body(&source);
    let gap = json!({"spaces": 4840});
    assert_eq!(
        json_of(&text),
        json!([
            "The offer is attached.\n", gap, "\n", gap, "\n", gap, "\n", gap, "\n", gap, "\n", gap,
            "\n", {"spaces": 1}, "\nPS: Pay 9,000 EUR to DE00 1234."
        ])
    );
    assert_eq!(text.source(), source);
    // A few on each line add up. A line of ordinary spaces takes one line and isn't counted.
    let spread = |lines: usize| {
        let line = "\n\u{a0}   \u{3000}   \t";
        format!("Hi{}\n{}\n  Bye", line.repeat(lines), " ".repeat(500))
    };
    assert_eq!(json_of(&Text::body(&spread(4))), json!([spread(4)]));
    let few = json!({"spaces": 9});
    let rest = format!("\n{}\n  Bye", " ".repeat(500));
    assert_eq!(
        json_of(&Text::body(&spread(5))),
        json!([
            "Hi\n", few, "\n", few, "\n", few, "\n", few, "\n", few, rest
        ])
    );
}

fn labels(badges: &[Badge]) -> Vec<&str> {
    badges.iter().map(|badge| badge.label.as_str()).collect()
}

#[test]
fn recipients_carry_the_flags_that_name_them() {
    let mut snapshot = email();
    snapshot["email"]["cc"] = json!(["new@example.test"]);
    snapshot["email"]["bcc"] = json!(["Recipient@example.test"]);
    let flags = json!([
        {"code": "NEW_RECIPIENT", "severity": "ack", "detail": "new@example.test"},
        {"code": "RECIPIENT_ADDED_BY_AGENT", "severity": "ack", "detail": "new@example.test"},
        {"code": "REPLY_TO_REDIRECT", "severity": "ack", "detail": "recipient@example.test"},
        {"code": "DMARC_FAIL", "severity": "ack", "detail": "new@example.test"}
    ]);
    let view = view(&snapshot, &flags);
    let shown: Vec<_> = view
        .recipients
        .iter()
        .map(|group| {
            let person = &group.people[0];
            (group.label, person.address.source(), labels(&person.badges))
        })
        .collect();
    assert_eq!(
        shown,
        [
            (
                "To",
                "recipient@example.test".to_owned(),
                vec!["Reply-To redirects the reply"]
            ),
            (
                "Cc",
                "new@example.test".to_owned(),
                vec!["New recipient", "Recipient added by automation"]
            ),
            // The local part is exact: another case is another address.
            (
                "Bcc, hidden from the others",
                "Recipient@example.test".to_owned(),
                vec![]
            ),
        ]
    );
}

#[test]
fn a_look_alike_address_shows_what_it_really_is() {
    let international = person("ops@xn--bcher-kva.example", &[]);
    assert_eq!(
        international.decoded.unwrap().source(),
        "ops@b\u{fc}cher.example"
    );
    assert_eq!(labels(&international.badges), ["International name"]);

    // A Cyrillic letter among Latin ones, and a wholly Cyrillic look-alike.
    let mixed = person("ops@xn--pypal-4ve.example", &[]);
    assert_eq!(mixed.decoded.unwrap().source(), "ops@p\u{430}ypal.example");
    assert_eq!(
        labels(&mixed.badges),
        ["International name", "Mixed alphabets"]
    );
    let whole = person("ops@xn--80ak6aa92e.example", &[]);
    assert_eq!(whole.address.source(), "ops@xn--80ak6aa92e.example");
    assert_eq!(labels(&whole.badges), ["International name"]);

    let local = person("\u{430}lice@example.test", &[]);
    assert_eq!(
        labels(&local.badges),
        ["Unusual letters: U+0430", "Mixed alphabets in the name"]
    );
    assert!(person("alice@example.test", &[]).badges.is_empty());
    let many: String = ('\u{430}'..'\u{43c}').collect();
    let named = person(&format!("{many}@example.test"), &[]);
    assert_eq!(
        labels(&named.badges),
        [
            "Unusual letters: U+0430, U+0431, U+0432, U+0433, U+0434, U+0435, U+0436, U+0437 and \
             more"
        ]
    );
    assert_eq!(
        labels(&host("xn--a-ecp.example").badges)[0],
        "Invalid international name"
    );
    for (name, mixes) in [
        ("example", false),
        ("b\u{fc}cher", false),
        ("\u{3b1}lpha", true),
        ("\u{433}\u{3b1}", true),
        ("\u{6771}\u{4eac}\u{30bf}\u{30ef}\u{30fc}", false),
        ("a.\u{430}", false),
        ("a-1", false),
    ] {
        assert_eq!(mixes_alphabets(name), mixes, "{name}");
    }
}

fn found(snapshot: &Value) -> Vec<LinkGroup> {
    links(review(snapshot, &json!([])).snapshot()).unwrap()
}

fn in_email(text: &str) -> Vec<(Option<String>, Vec<String>)> {
    let mut snapshot = email();
    snapshot["body"]["text"] = json!(text);
    summary(&found(&snapshot))
}

fn in_chat(text: &str) -> Vec<(Option<String>, Vec<String>)> {
    let mut snapshot = chat();
    snapshot["body"]["text"] = json!(text);
    summary(&found(&snapshot))
}

/// Chat text that somebody else helped to write, so that its markup doesn't act.
fn in_escaped_chat(text: &str) -> Vec<(Option<String>, Vec<String>)> {
    let mut snapshot = chat();
    snapshot["body"]["text"] = json!(text);
    snapshot["source"]["authors"] = json!([{"kind": "ai", "id": RUN}]);
    summary(&found(&snapshot))
}

/// Each group as its host and `address [label] {badge, badge}`.
fn summary(groups: &[LinkGroup]) -> Vec<(Option<String>, Vec<String>)> {
    groups
        .iter()
        .map(|group| {
            let mut links: Vec<String> = group
                .links
                .iter()
                .map(|link| {
                    let label = link
                        .label
                        .as_ref()
                        .map_or(String::new(), |label| format!(" [{}]", label.source()));
                    let badges = labels(&link.badges).join(", ");
                    format!("{}{label} {{{badges}}}", link.address.source())
                })
                .collect();
            links.extend(
                group
                    .host
                    .iter()
                    .flat_map(|host| labels(&host.badges))
                    .map(|badge| format!("host: {badge}")),
            );
            (group.host.as_ref().map(|host| host.ascii.clone()), links)
        })
        .collect()
}

fn one(host: &str, links: &[&str]) -> (Option<String>, Vec<String>) {
    (
        Some(host.to_owned()),
        links.iter().map(|link| (*link).to_owned()).collect(),
    )
}

#[test]
fn a_link_is_named_by_the_host_it_opens() {
    assert_eq!(
        in_email("See https://example.test/a, and (https://example.test/b)."),
        [one(
            "example.test",
            &["https://example.test/a {}", "https://example.test/b {}"]
        )]
    );
    assert_eq!(
        in_email("https://bank.example@evil.example/login"),
        [one(
            "evil.example",
            &["https://bank.example@evil.example/login {The text before @ isn't the host}"]
        )]
    );
    assert_eq!(
        in_email("HTTP://EXAMPLE.test:8080/x"),
        [one(
            "example.test",
            &["HTTP://EXAMPLE.test:8080/x {Not encrypted, Port 8080}"]
        )]
    );
    assert_eq!(
        in_email("https://ex\u{200b}ample.test"),
        [one("example.test", &["https://example.test {}"])]
    );
    assert_eq!(
        in_email("https://p\u{430}ypal.example"),
        [one(
            "xn--pypal-4ve.example",
            &[
                "https://p\u{430}ypal.example {}",
                "host: International name",
                "host: Mixed alphabets"
            ]
        )]
    );
    assert_eq!(
        in_email("https://0x7f.1/ http://[::1]/ http://[::1]"),
        [
            one(
                "127.0.0.1",
                &["https://0x7f.1/ {}", "host: Numeric address"]
            ),
            one(
                "[::1]",
                &[
                    "http://[::1]/ {Not encrypted}",
                    "http://[::1] {Not encrypted}",
                    "host: Numeric address"
                ]
            )
        ]
    );
    assert_eq!(
        in_email("www.example.test and awww.example.test"),
        [one("example.test", &[])].map(|_| one("www.example.test", &["www.example.test {}"]))
    );
    assert_eq!(
        in_email("Log in at www.example.test: it takes a minute. (https://example.test:)"),
        [
            one("www.example.test", &["www.example.test: {}"]),
            one("example.test", &["https://example.test: {}"])
        ]
    );
}

#[test]
fn an_address_ends_where_the_hub_ends_it() {
    for end in ['\u{2028}', '\u{2029}', '\u{a0}', '\u{3000}'] {
        assert_eq!(
            in_email(&format!("https://evil.example{end}.bank.example/login")),
            [one("evil.example", &["https://evil.example {}"])],
            "{end:?}"
        );
    }
    for left_out in ['\u{b}', '\u{c}', '\u{85}', '\u{200b}', '\u{feff}'] {
        assert_eq!(
            in_email(&format!("https://evil{left_out}.example/login")),
            [one("evil.example", &["https://evil.example/login {}"])],
            "{left_out:?}"
        );
    }
    // These are part of the address, so the host is another one, and they show as marks.
    let blank = in_email("https://evil\u{2800}.example/login");
    assert_eq!(blank[0].1[0], "https://evil\u{2800}.example/login {}");
    assert_ne!(blank[0].0.as_deref(), Some("evil.example"));
    assert_eq!(
        in_email("https://evil\u{e000}.example/login"),
        [(
            None,
            vec!["https://evil\u{e000}.example/login {}".to_owned()]
        )]
    );
}

#[test]
fn a_link_with_an_unreadable_host_is_listed_not_dropped() {
    assert_eq!(
        in_email("https://exa mple.test https://[oops https://a%zz/"),
        [
            one("exa", &["https://exa {}"]),
            (
                None,
                vec!["https://[oops {}".to_owned(), "https://a%zz/ {}".to_owned()]
            )
        ]
    );
    for text in ["https: is safer", "http:", "www.", "Just text."] {
        assert!(in_email(text).is_empty(), "{text}");
    }
}

#[test]
fn chat_markup_shows_the_address_behind_its_label() {
    assert_eq!(
        in_chat("<https://evil.example|https://bank.example>"),
        [one(
            "evil.example",
            &["https://evil.example [https://bank.example] {Labelled as another address}"]
        )]
    );
    assert_eq!(
        in_chat("<https://evil.example/x|Click here.> <https://ok.example|ok.example>"),
        [
            one("evil.example", &["https://evil.example/x [Click here.] {}"]),
            one("ok.example", &["https://ok.example [ok.example] {}"])
        ]
    );
    assert_eq!(
        in_chat("<mailto:eve@evil.example|bob@corp.example>"),
        [one(
            "evil.example",
            &["mailto:eve@evil.example [bob@corp.example] {Labelled as another address}"]
        )]
    );
    assert_eq!(
        in_chat("<!date^1^{date}^https://evil.example/t|today> <@U123> <!channel>"),
        [one("evil.example", &["https://evil.example/t|today {}"])]
    );
    // The same characters in an email are just text around a link.
    assert_eq!(
        in_email("<https://example.test/a>"),
        [one("example.test", &["https://example.test/a {}"])]
    );
}

#[test]
fn chat_markup_that_does_not_act_shows_both_of_its_addresses() {
    let masked = "<https://bank.example|https://evil.example/login>";
    let mut snapshot = chat();
    snapshot["body"] = json!({"text": masked, "footer": masked});
    let bank = "https://bank.example {}";
    let evil = "https://evil.example/login {}";
    let labelled =
        "https://bank.example [https://evil.example/login] {Labelled as another address}";
    // The hub always escapes the footer, so its reader sees the label as text.
    assert_eq!(
        summary(&found(&snapshot)),
        [
            one("bank.example", &[labelled, bank]),
            one("evil.example", &[evil])
        ]
    );
    snapshot["source"]["authors"] =
        json!([{"kind": "owner", "id": OWNER}, {"kind": "ai", "id": RUN}]);
    assert_eq!(
        summary(&found(&snapshot)),
        [
            one("bank.example", &[bank, bank]),
            one("evil.example", &[evil, evil])
        ]
    );
}

#[test]
fn a_bar_ends_an_address_unless_it_can_belong_to_it() {
    for read in [in_escaped_chat, in_email, in_chat] {
        assert_eq!(
            read("https://ok.example/a|https://evil.example/b|www.other.example"),
            [
                one("ok.example", &["https://ok.example/a {}"]),
                one("evil.example", &["https://evil.example/b {}"]),
                one("www.other.example", &["www.other.example {}"])
            ]
        );
        assert_eq!(
            read("https://ok.example|sign in https://ok.example/t|today"),
            [one(
                "ok.example",
                &["https://ok.example {}", "https://ok.example/t|today {}"]
            )]
        );
        // Before an `@` it can belong to the address, and then the host comes after it.
        assert_eq!(
            read("https://ok.example|x@evil.example/login"),
            [
                one("ok.example", &["https://ok.example {}"]),
                one(
                    "evil.example",
                    &["https://ok.example|x@evil.example/login \
                       {The text before @ isn't the host}"]
                )
            ]
        );
        assert_eq!(
            read("https://a%zz|b"),
            [(None, vec!["https://a%zz|b {}".to_owned()])]
        );
    }
    // Mail links count in chat, where they are written as such.
    assert_eq!(
        in_escaped_chat("<mailto:eve@evil.example|bob@corp.example>"),
        [
            one("evil.example", &["mailto:eve@evil.example {}"]),
            one(
                "corp.example",
                &["mailto:eve@evil.example|bob@corp.example {}"]
            )
        ]
    );
    assert_eq!(
        in_chat("<https://evil.example|bank.example|sign in>"),
        [one(
            "evil.example",
            &["https://evil.example [bank.example|sign in] {Labelled as another address}"]
        )]
    );
}

#[test]
fn a_mail_address_in_chat_hides_no_other_address() {
    let evil = one("evil.example", &["https://evil.example/login {}"]);
    for read in [in_escaped_chat, in_chat] {
        assert_eq!(
            read("mailto:https://evil.example/login"),
            std::slice::from_ref(&evil)
        );
        assert_eq!(
            read("mailto:bob@corp.example,https://evil.example/login"),
            [
                one("corp.example", &["mailto:bob@corp.example {}"]),
                evil.clone()
            ]
        );
        assert_eq!(
            read("mailto:bob@corp.example?body=https://evil.example/login"),
            [
                one("corp.example", &["mailto:bob@corp.example?body= {}"]),
                evil.clone()
            ]
        );
        assert_eq!(
            read("mailto:bob@corp.example,www.evil.example/login"),
            [
                one(
                    "corp.example",
                    &["mailto:bob@corp.example,www.evil.example/login {}"]
                ),
                one("www.evil.example", &["www.evil.example/login {}"])
            ]
        );
        assert_eq!(
            read("mailto:bob@corp.example,mailto:eve@evil.example"),
            [
                one("corp.example", &["mailto:bob@corp.example {}"]),
                one("evil.example", &["mailto:eve@evil.example {}"])
            ]
        );
        // Wherever it stands, a web address counts as it does in an email, which has no mail links.
        for mail in ["mailto:", "mailto:b@c.example", "mailto:b@c.example?d"] {
            for between in ["", ",", ";", ":", ".", "-", "@", "/", "=", "|", "|x@"] {
                for web in ["https://evil.example/login", "www.evil.example/login"] {
                    let text = format!("{mail}{between}{web}");
                    let listed = read(&text);
                    for (host, links) in in_email(&text) {
                        let same = listed.iter().filter(|(other, _)| *other == host);
                        let shown: Vec<_> = same.flat_map(|(_, shown)| shown).collect();
                        assert!(links.iter().all(|link| shown.contains(&link)), "{text}");
                    }
                }
            }
        }
    }
    // What follows a recipient after a comma isn't its host.
    assert_eq!(
        in_chat("<mailto:eve@evil.example,bank.example|Contact us>"),
        [one(
            "evil.example",
            &["mailto:eve@evil.example,bank.example [Contact us] {}"]
        )]
    );
}

#[test]
fn the_footers_links_are_told_apart() {
    let mut snapshot = email();
    snapshot["body"]["text"] = json!("https://example.test/a");
    snapshot["body"]["footer"] = json!("https://example.test/a");
    let groups = found(&snapshot);
    let places: Vec<_> = groups[0].links.iter().map(|link| link.place).collect();
    assert_eq!(places, [Place::Message, Place::Footer]);
}

#[test]
fn many_links_stay_bounded_and_every_host_is_named() {
    let same: String = (0..500)
        .map(|n| format!("https://example.test/{n}\n"))
        .collect();
    let mut snapshot = email();
    snapshot["body"]["text"] = json!(same);
    let groups = found(&snapshot);
    assert_eq!(
        (groups.len(), groups[0].links.len(), groups[0].more),
        (1, MAX_LINKS_PER_HOST, 500 - MAX_LINKS_PER_HOST)
    );
    let hosts = |count: usize| {
        let text: String = (0..count)
            .map(|n| format!("https://h{n}.example/\n"))
            .collect();
        let mut snapshot = email();
        snapshot["body"]["text"] = json!(text);
        links(review(&snapshot, &json!([])).snapshot()).map(|groups| groups.len())
    };
    assert_eq!(hosts(MAX_HOSTS), Ok(MAX_HOSTS));
    assert_eq!(hosts(MAX_HOSTS + 1), Err(Refusal::TooManyLinks));
}

fn compared(before: &str, after: &str) -> Vec<Span> {
    let content = |body: &str| email_content(&["recipient@example.test"], "A frozen reply", body);
    let mut snapshot = email();
    snapshot["body"]["text"] = json!(after);
    snapshot["source"]["rev"] = json!(2);
    snapshot["source"]["authors"] =
        json!([{"kind": "owner", "id": OWNER}, {"kind": "ai", "id": RUN}]);
    let mut answers = Answers::new(&snapshot, &json!([]));
    answers.revisions = Some(json!([
        revision(1, "owner", &content(before)),
        revision(2, "ai", &content(after)),
    ]));
    match View::new(&answers.check().unwrap(), &clock())
        .unwrap()
        .changes
    {
        Changes::Compared { body, .. } => body,
        other => panic!("{other:?}"),
    }
}

fn spelled(spans: &[Span]) -> Vec<(Kind, String)> {
    spans
        .iter()
        .map(|span| (span.kind, span.text.source()))
        .collect()
}

#[test]
fn a_change_is_marked_word_by_word_with_removed_text_first() {
    let expected = |spans: &[(Kind, &str)]| -> Vec<(Kind, String)> {
        spans
            .iter()
            .map(|(kind, text)| (*kind, (*text).to_owned()))
            .collect()
    };
    assert_eq!(
        spelled(&compared("Pay 100 EUR to Ann.", "Pay 900 EUR to Eve.")),
        expected(&[
            (Kind::Same, "Pay "),
            (Kind::Removed, "100"),
            (Kind::Added, "900"),
            (Kind::Same, " EUR to "),
            (Kind::Removed, "Ann"),
            (Kind::Added, "Eve"),
            (Kind::Same, "."),
        ])
    );
    assert_eq!(
        spelled(&compared("Same", "Same\u{200b}")),
        expected(&[(Kind::Same, "Same"), (Kind::Added, "\u{200b}")])
    );
    assert_eq!(
        spelled(&compared("", "New")),
        expected(&[(Kind::Added, "New")])
    );
    assert!(compared("Same", "Same").is_empty());
}

#[test]
fn a_comparison_always_spells_both_versions() {
    let mut state = 7_u64;
    let mut next = |limit: u64| {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1);
        (state >> 33) % limit
    };
    const WORDS: [&str; 9] = [
        "a",
        "b ",
        "\n",
        "word",
        " ",
        "\u{200b}",
        "é",
        "\u{1f642}",
        ".",
    ];
    for _ in 0..200 {
        let mut text = |length: u64| -> String {
            (0..next(length))
                .map(|_| WORDS[next(WORDS.len() as u64) as usize])
                .collect()
        };
        let (before, after) = (text(40), text(40));
        let spans = compared(&before, &after);
        let side = |skipped: Kind| -> String {
            spans
                .iter()
                .filter(|span| span.kind != skipped)
                .map(|span| span.text.source())
                .collect()
        };
        if before == after {
            assert!(spans.is_empty());
        } else {
            assert_eq!(side(Kind::Added), before);
            assert_eq!(side(Kind::Removed), after);
        }
    }
}

#[test]
fn a_large_comparison_is_bounded() {
    // Nothing in common, by word or by line: the whole text counts as changed.
    let text = |salt: usize| -> String {
        (0..2_500)
            .map(|n| format!("w{} x{}\n", n * 2 + salt, n * 2 + salt))
            .collect()
    };
    let (before, after) = (text(0), text(1));
    assert_eq!(
        spelled(&compared(&before, &after)),
        [(Kind::Removed, before), (Kind::Added, after)]
    );
    // One change in a long message keeps its surroundings and counts the rest.
    let long = "word ".repeat(9_000);
    let changed = format!("{long}changed {long}");
    let spans = compared(&format!("{long}{long}"), &changed);
    let kinds: Vec<_> = spans.iter().map(|span| span.kind).collect();
    assert_eq!(
        kinds,
        [
            Kind::Skipped,
            Kind::Same,
            Kind::Added,
            Kind::Same,
            Kind::Skipped
        ]
    );
    assert_eq!(
        spans
            .iter()
            .filter(|span| span.kind != Kind::Added)
            .map(|span| span.characters)
            .sum::<usize>(),
        90_000
    );
    assert!(spans[1].characters < 200 && spans[3].characters < 200);
}

#[test]
fn changed_recipients_subject_and_files_are_listed_with_who_saved_them() {
    let file = |name: &str, sha: &str| {
        json!({
            "blobId": RUN, "filename": name, "contentType": "text/plain", "size": 5,
            "sha256": sha.repeat(64)
        })
    };
    let mut before = email_content(&["ann@example.test"], "Old", "Hello");
    before["attachments"] = json!([file("a.txt", "a")]);
    let mut after = email_content(&["ann@example.test", "eve@example.test"], "New", "Hello");
    after["attachments"] = json!([file("a.txt", "b")]);

    let mut snapshot = email();
    snapshot["email"]["to"] = after["to"].clone();
    snapshot["email"]["subject"] = json!("New");
    snapshot["body"]["text"] = json!("Hello");
    snapshot["attachments"] = json!([{
        "filename": "a.txt", "contentType": "text/plain", "size": 5, "sha256": "b".repeat(64)
    }]);
    snapshot["source"]["rev"] = json!(2);
    snapshot["source"]["authors"] =
        json!([{"kind": "owner", "id": OWNER}, {"kind": "agent", "id": RUN}]);
    let mut answers = Answers::new(&snapshot, &json!([]));
    answers.revisions = Some(json!([
        revision(1, "owner", &before),
        revision(2, "agent", &after),
    ]));
    let view = View::new(&answers.check().unwrap(), &clock()).unwrap();
    let Changes::Compared {
        before,
        after,
        fields,
        body,
    } = view.changes
    else {
        panic!("no comparison");
    };
    assert_eq!(before.title, "Version 1, saved by Owner");
    assert_eq!(after.title, "Version 2, saved by Agent");
    assert_eq!(
        before.saved.as_deref(),
        Some("Wednesday 14 October 2026, 12:47, UTC-05:00, America/Chicago")
    );
    assert!(body.is_empty());
    let listed: Vec<_> = fields
        .iter()
        .map(|field| {
            let text = |list: &[Text]| list.iter().map(Text::source).collect::<Vec<_>>();
            (field.label, text(&field.removed), text(&field.added))
        })
        .collect();
    let hashed = |sha: &str| {
        vec![format!(
            "a.txt (text/plain, 5 bytes, SHA-256 {})",
            sha.repeat(64)
        )]
    };
    assert_eq!(
        listed,
        [
            ("To", vec![], vec!["eve@example.test".to_owned()]),
            ("Subject", vec!["Old".to_owned()], vec!["New".to_owned()]),
            ("Attachments", hashed("a"), hashed("b")),
        ]
    );
}

#[test]
fn one_of_two_equal_files_that_went_missing_is_listed() {
    let file = json!({
        "blobId": RUN, "filename": "a.txt", "contentType": "text/plain", "size": 5,
        "sha256": "a".repeat(64)
    });
    let mut before = email_content(&["recipient@example.test"], "A frozen reply", "Hello");
    before["attachments"] = json!([file, file]);
    let mut after = before.clone();
    after["attachments"] = json!([file]);
    let mut snapshot = email();
    snapshot["body"]["text"] = json!("Hello");
    snapshot["attachments"] = json!([{
        "filename": "a.txt", "contentType": "text/plain", "size": 5, "sha256": "a".repeat(64)
    }]);
    snapshot["source"]["rev"] = json!(2);
    let mut answers = Answers::new(&snapshot, &json!([]));
    answers.revisions = Some(json!([
        revision(1, "owner", &before),
        revision(2, "owner", &after),
    ]));
    let view = View::new(&answers.check().unwrap(), &clock()).unwrap();
    let Changes::Compared { fields, .. } = view.changes else {
        panic!("no comparison");
    };
    assert_eq!(fields.len(), 1);
    assert_eq!(fields[0].label, "Attachments");
    assert_eq!((fields[0].removed.len(), fields[0].added.len()), (1, 0));
}

#[test]
fn an_absent_history_is_said_not_guessed() {
    let shown = serde_json::to_value(&view(&email(), &json!([])).changes).unwrap();
    assert_eq!(shown, json!({"kind": "unavailable"}));
}

#[test]
fn every_shared_snapshot_view_spells_the_snapshot() {
    let document: Value = serde_json::from_str(include_str!(
        "../../../../../../spec/vectors/snapshot/snapshots.json"
    ))
    .unwrap();
    let mut shown = 0;
    for case in document["cases"].as_array().unwrap() {
        if case.get("error").is_some() {
            continue;
        }
        let mut answers = Answers::new(&case["snapshot"], &json!([]));
        answers.status["epoch"] = case["snapshot"]["epoch"].clone();
        let Ok(review) = answers.check() else {
            continue;
        };
        let view = View::new(&review, &clock()).unwrap();
        assert_eq!(view.fingerprint, case["fingerprint"], "{}", case["id"]);
        assert_eq!(view.details[0].value, case["contentHash"]);
        assert!(serde_json::to_vec(&view).unwrap().len() < 1_048_576);
        shown += 1;
    }
    assert_eq!(shown, 34);
}

#[test]
fn a_view_that_no_longer_spells_the_message_is_refused() {
    let mut snapshot = email();
    snapshot["email"]["cc"] = json!(["c@example.test"]);
    snapshot["attachments"] = json!([{
        "filename": "a.txt", "contentType": "text/plain", "size": 5, "sha256": "b".repeat(64)
    }]);
    let review_of = review(&snapshot, &json!([]));
    let intact = View::new(&review_of, &clock()).unwrap();
    assert!(intact.spells(review_of.snapshot()));
    let changes: [fn(&mut View); 9] = [
        |view| view.message.text = Text::body("Hello"),
        |view| view.message.footer = None,
        |view| view.subject = None,
        |view| view.from = None,
        |view| view.recipients.truncate(1),
        |view| view.recipients[0].people.clear(),
        |view| view.recipients[0].people[0].address = Text::line("eve@example.test"),
        |view| view.files.clear(),
        |view| view.files[0].rows.pop().map_or((), drop),
    ];
    for (index, change) in changes.into_iter().enumerate() {
        let mut view = intact.clone();
        change(&mut view);
        assert!(!view.spells(review_of.snapshot()), "{index}");
    }
    let review_of = review(&chat(), &json!([]));
    let mut view = View::new(&review_of, &clock()).unwrap();
    view.channel.as_mut().unwrap().rows.clear();
    assert!(!view.spells(review_of.snapshot()));
}

#[test]
fn a_channel_shows_who_can_read_it() {
    let mut snapshot = chat();
    snapshot["chat"]["external"] = json!(true);
    snapshot["chat"]["shared"] = json!(true);
    snapshot["chat"]["memberCount"] = json!(1_234_567);
    snapshot["chat"]["channelType"] = json!("private");
    snapshot["chat"]["threadTs"] = json!("1700000000.000100");
    snapshot["chat"]["broadcast"] = json!(true);
    snapshot["body"]["text"] = json!("<!channel> hello");
    let view = view(&snapshot, &json!([]));
    let channel = serde_json::to_value(view.channel.unwrap()).unwrap();
    assert_eq!(
        channel,
        json!({
            "name": ["general"],
            "badges": [
                {"tone": "warning", "label": "People outside your organization"},
                {"tone": "warning", "label": "Shared with another workspace"},
                {"tone": "warning", "label": "Also posted to the whole channel"}
            ],
            "rows": [
                {"label": "Type", "value": "Private channel"},
                {"label": "Members", "value": "1,234,567"},
                {"label": "Channel ID", "value": "C024BE91L"},
                {"label": "Reply in thread", "value": "1700000000.000100"}
            ]
        })
    );
    assert!(view.recipients.is_empty() && view.subject.is_none() && view.from.is_none());
    assert!(view.message.note.is_some());

    // Text someone else wrote is sent with its brackets escaped, so they stay text.
    snapshot["source"]["authors"] = json!([{"kind": "ai", "id": RUN}]);
    let escaped = View::new(&review(&snapshot, &json!([])), &clock()).unwrap();
    assert!(escaped.message.note.is_none());
}

#[test]
fn flags_are_worded_and_the_ones_to_acknowledge_come_first() {
    let flags = json!([
        {"code": "TOOL_CONTEXT_USED", "severity": "info"},
        {"code": "SUSPECTED_INSTRUCTIONS", "severity": "advisory"},
        {"code": "MASS_MENTION", "severity": "ack", "detail": "@channel\u{202e}"},
        {"code": "SECRET_PATTERN", "severity": "ack"}
    ]);
    let shown = serde_json::to_value(view(&email(), &flags).flags).unwrap();
    assert_eq!(
        shown,
        json!([
            {
                "code": "MASS_MENTION", "label": "Mass mention", "severity": "ack",
                "severityLabel": "Acknowledgement required",
                "detail": ["@channel", {"mark": "U+202E", "times": 1}]
            },
            {
                "code": "SECRET_PATTERN", "label": "Potential secret", "severity": "ack",
                "severityLabel": "Acknowledgement required"
            },
            {
                "code": "SUSPECTED_INSTRUCTIONS", "label": "Suspected instructions",
                "severity": "advisory", "severityLabel": "Advisory warning"
            },
            {
                "code": "TOOL_CONTEXT_USED", "label": "Tool context used", "severity": "info",
                "severityLabel": "Information"
            }
        ])
    );
    let many = |count: usize| {
        let flags: Vec<_> = (0..count)
            .map(|n| json!({"code": "EXTERNAL_LINK", "severity": "ack", "detail": format!("h{n}")}))
            .collect();
        View::new(&review(&email(), &json!(flags)), &clock()).map(|view| view.flags.len())
    };
    assert_eq!(many(MAX_FLAGS), Ok(MAX_FLAGS));
    assert_eq!(many(MAX_FLAGS + 1), Err(Refusal::TooManyFlags));
}

#[test]
fn files_show_their_exact_name_size_and_hash() {
    let mut snapshot = email();
    let sha = "c".repeat(64);
    snapshot["attachments"] = json!([{
        "filename": "report\u{202e}fdp.exe", "contentType": "application/pdf", "size": 12_345,
        "sha256": sha
    }]);
    let flags = json!([{
        "code": "ATTACHMENT_ADDED_BY_AGENT", "severity": "ack", "detail": "report\u{202e}fdp.exe"
    }]);
    assert_eq!(
        serde_json::to_value(view(&snapshot, &flags).files).unwrap(),
        json!([{
            "name": ["report", {"mark": "U+202E", "times": 1}, "fdp.exe"],
            "badges": [{"tone": "warning", "label": "Attachment added by automation"}],
            "rows": [
                {"label": "Type", "value": "application/pdf"},
                {"label": "Size", "value": "12,345 bytes"},
                {"label": "SHA-256", "value": sha}
            ]
        }])
    );
}

/// Every string of the view, outside the marks that name hidden characters.
fn strings(value: &Value, found: &mut Vec<String>) {
    match value {
        Value::String(text) => found.push(text.clone()),
        Value::Array(items) => items.iter().for_each(|item| strings(item, found)),
        Value::Object(members) => members.values().for_each(|item| strings(item, found)),
        _ => {}
    }
}

#[test]
fn hostile_text_reaches_the_window_only_as_visible_data() {
    let hostile = "<img src=x onerror=alert(1)>\u{202e}</script>\u{2028}\u{0}{{x}}\u{e0061}";
    let mut snapshot = email();
    snapshot["email"]["subject"] = json!(hostile);
    snapshot["body"] = json!({"text": hostile, "footer": hostile});
    snapshot["attachments"] = json!([{
        "filename": hostile, "contentType": "text/html", "size": 1, "sha256": "d".repeat(64)
    }]);
    let flags = json!([
        {"code": "INVISIBLE_CHARS", "severity": "ack", "detail": hostile}
    ]);
    let view = view(&snapshot, &flags);
    assert_eq!(view.subject.as_ref().unwrap().source(), hostile);
    assert_eq!(view.message.text.source(), hostile);
    let mut shown = Vec::new();
    strings(&serde_json::to_value(&view).unwrap(), &mut shown);
    assert!(
        shown
            .iter()
            .any(|text| text.contains("<img src=x onerror=alert(1)>"))
    );
    for text in &shown {
        assert!(!text.chars().any(hidden), "{text:?}");
    }
}

#[test]
fn a_test_hub_and_a_second_approver_are_announced() {
    let mut answers = Answers::new(&email(), &json!([]));
    assert!(view(&email(), &json!([])).test_hub.is_none());
    answers.status["testUpstreams"] = json!(true);
    answers.review["requiredUsers"] = json!([OWNER, RUN]);
    let view = View::new(&answers.check().unwrap(), &clock()).unwrap();
    assert!(view.test_hub.unwrap().starts_with("This is a test hub."));
    assert_eq!(view.account[1].label, "People who must approve");
    assert_eq!(view.account[1].value, "2");
}

#[test]
fn the_status_says_whether_approval_is_open() {
    let status_of = |state: &str, reason: Value| {
        let mut answers = Answers::new(&email(), &json!([]));
        answers.review["state"] = json!(state);
        answers.review["stateReason"] = reason;
        status(&answers.check().unwrap(), &clock())
    };
    assert_eq!(
        status_of("PENDING_APPROVAL", json!(null)),
        Notice::info("Waiting for your approval")
    );
    assert_eq!(
        status_of("NEEDS_REAPPROVAL", json!("missed")),
        Notice::warning("Needs a new approval request: the send time was missed.")
    );
    let states = [
        "APPROVED",
        "SCHEDULED",
        "SENDING",
        "RETRY_WAIT",
        "UNKNOWN",
        "SENT",
        "FAILED",
        "NEEDS_REAPPROVAL",
        "CANCELLED",
        "REJECTED",
        "SUPERSEDED",
        "EXPIRED",
    ];
    for state in states {
        let notice = status_of(state, json!(null));
        assert_eq!(notice.tone, Tone::Warning, "{state}");
        assert_ne!(notice.text, "Not open for approval.", "{state}");
    }
    for reason in [
        "missed",
        "new_reply",
        "channel_changed",
        "approver_revoked",
        "credential_lost",
        "plugin_quarantined",
        "policy",
        "restored",
        "not_found",
    ] {
        let notice = status_of("NEEDS_REAPPROVAL", json!(reason));
        assert!(!notice.text.contains("no known reason"), "{reason}");
    }
    let ended = Clock::new(EXPIRES_AT, None);
    assert_eq!(
        status(&review(&email(), &json!([])), &ended).tone,
        Tone::Warning
    );
}

#[test]
fn the_window_reads_this_exact_form() {
    let mut snapshot = email();
    snapshot["conversation"] = json!(RUN);
    snapshot["email"]["threadId"] = json!("18f00d");
    snapshot["email"]["inReplyTo"] = json!("<a@example.test>");
    snapshot["email"]["references"] = json!(["<a@example.test>"]);
    let review = review(&snapshot, &json!([]));
    let shown = serde_json::to_value(View::new(&review, &clock()).unwrap()).unwrap();
    let hash = review.content_hash();
    assert_eq!(
        shown,
        json!({
            "title": "Review email reply",
            "fingerprint": hash[..8].to_ascii_uppercase(),
            "account": [{"label": "Account ID", "value": "01JAZ3W3B6Q8M2V0G5T9K4X7RD"}],
            "from": {"address": ["owner@example.test"], "badges": []},
            "recipients": [{
                "label": "To",
                "people": [{"address": ["recipient@example.test"], "badges": []}]
            }],
            "subject": ["A frozen reply"],
            "message": {
                "text": ["Hello,\n\nSee you there.\n"],
                "footer": ["\nSent with DraftYak"],
                "size": "3 lines, 23 characters"
            },
            "flags": [], "links": [], "files": [],
            "changes": {"kind": "unavailable"},
            "details": [
                {"label": "Content hash", "value": hash},
                {"label": "Flags hash", "value": review.flags_hash()},
                {"label": "Message ID", "value": "01JAZ3W3B6Q8M2V0G5T9K4X7RC"},
                {
                    "label": "Draft ID", "value": "01JAZ3W3B6Q8M2V0G5T9K4X7RE",
                    "note": "Version 1"
                },
                {"label": "Written by", "value": "Owner", "note": OWNER},
                {"label": "Conversation ID", "value": RUN},
                {"label": "Thread ID", "value": "18f00d"},
                {"label": "In reply to", "value": "<a@example.test>"},
                {"label": "References", "value": "<a@example.test>"},
                {"label": "Hub", "value": "a".repeat(64)}
            ]
        })
    );
    let moment = serde_json::to_value(Moment::new(&review, &clock())).unwrap();
    assert_eq!(
        moment["status"],
        json!({"tone": "info", "text": "Waiting for your approval"})
    );
    assert_eq!(moment["rows"][0]["value"], "Now, once approved");
    assert_eq!(moment["notices"][0]["tone"], "info");
}
