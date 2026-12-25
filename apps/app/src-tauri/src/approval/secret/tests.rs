use serde_json::json;
use zeroize::Zeroizing;

use super::{Secret, object, room};
use crate::approval::panel::Press;

fn secret(value: &str) -> Secret {
    Secret(Zeroizing::new(value.to_owned()))
}

#[test]
fn a_value_leaves_the_press_and_is_never_printed() {
    let mut press = Press::default();
    press
        .typed
        .insert("key".into(), Zeroizing::new("DYTEST-key-1".into()));
    let key = Secret::take(&mut press, "key");
    assert_eq!(key.reveal(), "DYTEST-key-1");
    assert!(press.typed.is_empty());
    assert_eq!(Secret::take(&mut press, "key").reveal(), "");
    assert_eq!(
        format!("{key:?} {:#?}", Some(&key)),
        "Secret(..) Some(\n    Secret(..),\n)"
    );
}

#[test]
fn a_value_that_the_hub_can_not_take_is_named_without_repeating_it() {
    let fault = |value: &str| secret(value).fault("key", 16);
    for good in ["DYTEST-key-1", "k", "\"\\~!", &"k".repeat(16)] {
        assert_eq!(fault(good), None, "{good}");
    }
    assert_eq!(fault("").unwrap(), "The key is missing.");
    for (value, words) in [
        (" DYTEST-key-1", "a space or a line break in the key"),
        ("DYTEST-key-1 ", "a space or a line break in the key"),
        ("DYTEST\nkey-1", "a space or a line break in the key"),
        ("DYTEST\tkey-1", "a space or a line break in the key"),
        ("DYTEST\u{a0}key-1", "a space or a line break in the key"),
        ("DYTEST\u{2028}key-1", "a space or a line break in the key"),
        ("DYTEST-k\u{435}y-1", "a character in the key"),
        ("DYTEST\u{200b}key-1", "a character in the key"),
        ("DYTEST\u{7f}key-1", "a character in the key"),
        ("DYTEST\0key-1", "a character in the key"),
        ("DYTEST-key-123456", "The key is too long."),
    ] {
        let said = fault(value).unwrap();
        assert!(said.contains(words), "{value:?}: {said}");
        assert!(!said.contains("DYTEST"), "{said}");
    }
}

#[test]
fn a_body_holds_the_values_as_they_are_and_never_outgrows_its_memory() {
    let quotes = "\"\\/~k";
    let body = object(&[("userToken", quotes), ("appToken", "k")]);
    assert_eq!(*body, *br#"{"userToken":"\"\\/~k","appToken":"k"}"#);
    assert_eq!(*object(&[]), *b"{}");
    for worst in [
        "\u{1}".repeat(9),
        "\"".repeat(9),
        "\u{e9}".repeat(9),
        String::new(),
    ] {
        let members = [(worst.as_str(), worst.as_str()), ("b", worst.as_str())];
        let body = object(&members);
        assert!(body.len() <= room(&members) && room(&members) <= body.capacity());
        let read: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(read[&worst], json!(worst));
    }
}
