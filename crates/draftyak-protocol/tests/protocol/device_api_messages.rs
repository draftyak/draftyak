use draftyak_protocol::{
    device_api::{self as api, messages},
    sign::base64url_encode,
};
use serde_json::{Value, json};

const MESSAGE: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RS";
const OTHER: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RK";

fn link(message: &str, number: Value, address: &str) -> Value {
    json!({"messageId":message,"link":number,"address":address})
}
fn takes(address: &str) -> bool {
    let answer = link(MESSAGE, json!(1), address);
    api::check_route_response_bytes("message-link", &serde_json::to_vec(&answer).unwrap())
}

#[test]
fn a_links_address_is_one_that_a_browser_takes_as_it_stands() {
    for address in [
        "https://news.example.test/",
        "http://news.example.test:8080/a?b=c#d",
        "https://a_b.example.test./?a[]=1",
        "http://192.0.2.10/",
        "http://192.0.2.10.example.test/",
        "https://[2001:db8::10]:8443/",
        "https://news.example.test/.well-known/...?a/../b#/./c",
        "https://news.example.test/a'b?c#'",
    ] {
        assert!(takes(address), "{address}");
    }
    for address in [
        "",
        "https://news.example.test",
        "HTTPS://news.example.test/",
        "https://News.example.test/",
        "https://news.example.test:443/",
        "http://news.example.test:80/",
        "https://news.example.test:/",
        "https://news.example.test:65536/",
        "https://owner@news.example.test/",
        "https://news..example.test/",
        "https://[2001:DB8::10]/",
        "https://[2001:db8::10/",
        "http://3221225994/",
        "http://192.0.2.0x0a/",
        "http://192.0.2.256/",
        "http://192.0.2.10./",
        "https://news.example.1/",
        "file:///C:/DYTEST",
        "javascript:alert(1)//",
        "https://news.example.test/a/../b",
        "https://news.example.test/a/.%2E/b",
        "https://news.example.test/a/%2e?b",
        "https://news.example.test/a/..",
        "https://news.example.test/.#a",
        "https://news.example.test/?q='x'",
    ] {
        assert!(!takes(address), "{address}");
    }
    for sign in "\"<>\\^`{|} \t\n\0\u{7f}\u{e9}".chars() {
        for address in [
            format!("https://news.example.test/{sign}"),
            format!("https://news.example.test{sign}/"),
        ] {
            assert!(!takes(&address), "{address:?}");
        }
    }
    let longest = format!("{:a<4096}", "https://news.example.test/");
    assert_eq!(longest.len(), messages::LINK_ADDRESS_MAX);
    assert!(takes(&longest));
    assert!(!takes(&format!("{longest}a")));
}

#[test]
fn only_the_address_of_the_asked_link_is_an_answer() {
    const ADDRESS: &str = "https://news.example.test/";
    for (message, number, valid) in [
        (MESSAGE, json!(512), true),
        (MESSAGE, json!(511), false),
        (MESSAGE, json!(513), false),
        (MESSAGE, json!("512"), false),
        (OTHER, json!(512), false),
    ] {
        let answer = link(message, number, ADDRESS);
        let request = json!({"messageId":MESSAGE,"link":messages::MESSAGE_LINKS_MAX});
        assert_eq!(
            messages::check_message_link(&answer, &request),
            valid,
            "{answer} for {request}"
        );
    }
}

#[test]
fn an_attachment_has_only_the_parts_that_its_size_gives_it() {
    const PART: u64 = messages::ATTACHMENT_PART_BYTES;
    const LARGEST: u64 = messages::ATTACHMENT_MAX_BYTES;
    for (size, offset, length, valid) in [
        (0, 0, 0, true),
        (0, 0, 1, false),
        (0, PART, 0, false),
        (1, 0, 1, true),
        (PART, 0, PART, true),
        (PART, PART, 0, false),
        (PART + 1, PART, 1, true),
        (PART + 1, PART, 2, false),
        (PART + 1, 1, PART, false),
        (LARGEST, LARGEST - PART, PART, true),
        (LARGEST, LARGEST, 0, false),
        (LARGEST + 1, 0, PART, false),
        (u64::MAX, 0, PART, false),
    ] {
        let request = json!({"messageId":MESSAGE,"sha256":"a".repeat(64),"offset":offset});
        let mut part = request.clone();
        part["data"] = json!(base64url_encode(&vec![0; length as usize]));
        assert_eq!(
            messages::check_attachment_part(&part, &request, size),
            valid,
            "{length} bytes at {offset} of {size}"
        );
    }
}
