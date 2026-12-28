//! Reads what the hub's own tests check its capsule with, so both read the same bytes.

use draftyak_recovery_capsule::{
    BackupHeader, CODE_BYTES, CODE_TEXT_BYTES, HEADER_BYTES, HeaderError, KEY_BYTES, parse_code,
};
use serde_json::Value;

const VECTOR: &str =
    include_str!("../../../apps/hub/test/recovery/fixtures/recovery-capsule-v1.json");
const VERSION_AT: usize = 4;
const LENGTH_AT: usize = 5;
const CAPSULE_AT: usize = 45;
const BINDING_AT: usize = 139;

struct Vector {
    header: [u8; HEADER_BYTES],
    code_text: String,
    code: [u8; CODE_BYTES],
    key: [u8; KEY_BYTES],
    image_bytes: u64,
}

fn hex<const LENGTH: usize>(text: &str) -> [u8; LENGTH] {
    assert_eq!(text.len(), LENGTH * 2, "another length than the format's");
    std::array::from_fn(|at| {
        u8::from_str_radix(&text[at * 2..at * 2 + 2], 16).expect("not two hexadecimal digits")
    })
}

fn vector() -> Vector {
    let vector: Value = serde_json::from_str(VECTOR).expect("not JSON");
    let text = |name: &str| vector[name].as_str().expect("a text is missing").to_owned();
    assert_eq!(text("format"), "draftyak.vectors.recovery-capsule.v1");
    Vector {
        header: hex(&text("backupHeaderHex")),
        code_text: text("recoveryCode"),
        code: hex(&text("codeHex")),
        key: hex(&text("masterKeyHex")),
        image_bytes: vector["imageBytes"].as_u64().expect("no size"),
    }
}

fn read(bytes: &[u8]) -> BackupHeader {
    BackupHeader::read(bytes).unwrap_or_else(|error| panic!("{error:?}"))
}

fn refused(bytes: &[u8]) -> HeaderError {
    BackupHeader::read(bytes)
        .err()
        .expect("read as a backup of this version")
}

fn changed(at: usize, value: u8) -> [u8; HEADER_BYTES] {
    let mut header = vector().header;
    assert_ne!(header[at], value, "nothing would change");
    header[at] = value;
    header
}

#[test]
fn the_hubs_own_backup_gives_back_its_key() {
    let vector = vector();
    let header = read(&vector.header);
    assert_eq!(
        header.file_bytes(),
        HEADER_BYTES as u64 + vector.image_bytes
    );
    let key = header.master_key(&vector.code).expect("not opened");
    assert_eq!(*key, vector.key);
}

#[test]
fn another_code_opens_nothing() {
    let vector = vector();
    for at in 0..CODE_BYTES {
        let mut code = vector.code;
        code[at] ^= 1;
        assert!(read(&vector.header).master_key(&code).is_none(), "{at}");
    }
}

#[test]
fn a_changed_capsule_opens_nothing() {
    let vector = vector();
    for at in CAPSULE_AT..BINDING_AT {
        let header = BackupHeader::read(&changed(at, vector.header[at] ^ 0x80));
        let opened = header
            .ok()
            .and_then(|header| header.master_key(&vector.code));
        assert!(opened.is_none(), "byte {at} doesn't count");
    }
}

#[test]
fn only_a_backup_of_this_version_is_read() {
    let whole = vector().header;
    for at in (0..VERSION_AT).chain([CAPSULE_AT, CAPSULE_AT + 17, BINDING_AT, BINDING_AT + 4]) {
        assert_eq!(
            refused(&changed(at, whole[at] ^ 1)),
            HeaderError::NotABackup,
            "{at}"
        );
    }
    assert_eq!(refused(&changed(VERSION_AT, 0)), HeaderError::NotABackup);
    let longer = [&whole[..], &[0]].concat();
    for cut in [
        &[][..],
        &whole[..4],
        &whole[..5],
        &whole[..HEADER_BYTES - 1],
        &longer,
    ] {
        assert_eq!(refused(cut), HeaderError::NotABackup, "{} bytes", cut.len());
    }
}

#[test]
fn a_later_version_is_told_from_the_first_bytes() {
    for version in [2, u8::MAX] {
        let header = changed(VERSION_AT, version);
        assert_eq!(refused(&header), HeaderError::Later);
        assert_eq!(refused(&header[..=VERSION_AT]), HeaderError::Later);
    }
}

#[test]
fn a_size_that_the_hub_never_writes_is_refused() {
    let sized = |bytes: u64| {
        let mut header = vector().header;
        header[LENGTH_AT..LENGTH_AT + 8].copy_from_slice(&bytes.to_be_bytes());
        header
    };
    let most = (1 << 53) - 1;
    for bytes in [0, most + 1, u64::MAX] {
        assert_eq!(refused(&sized(bytes)), HeaderError::NotABackup, "{bytes}");
    }
    for bytes in [1, most] {
        assert_eq!(
            read(&sized(bytes)).file_bytes(),
            HEADER_BYTES as u64 + bytes
        );
    }
}

#[test]
fn a_typed_code_is_read_however_its_groups_are_parted() {
    let vector = vector();
    let shown = &vector.code_text;
    assert_eq!(shown.len(), CODE_TEXT_BYTES);
    let forms = [
        shown.clone(),
        shown.to_ascii_lowercase(),
        shown.replace('-', ""),
        shown.replace('-', " "),
        format!(" {shown} "),
    ];
    for form in &forms {
        assert_eq!(parse_code(form).as_deref(), Some(&vector.code), "{form}");
    }
    assert_eq!(
        parse_code(&"A".repeat(32)).as_deref(),
        Some(&[0; CODE_BYTES])
    );
    assert_eq!(
        parse_code(&"7".repeat(32)).as_deref(),
        Some(&[0xff; CODE_BYTES])
    );
}

#[test]
fn any_other_text_is_no_code() {
    let shown = vector().code_text;
    let one = shown.char_indices().nth(1).expect("empty").1;
    let others = [
        String::new(),
        shown[1..].to_owned(),
        format!("{shown}A"),
        shown.replacen(one, "0", 1),
        shown.replacen(one, "1", 1),
        shown.replacen(one, "8", 1),
        shown.replacen(one, "\u{c4}", 1),
        shown.replacen('-', "_", 1),
        shown.replacen('-', "\t", 1),
    ];
    for text in &others {
        assert!(parse_code(text).is_none(), "{text}");
    }
}
