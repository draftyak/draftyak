use super::*;
use std::io::Cursor;

struct Fragments<R>(R);

impl<R: Read> Read for Fragments<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = buffer.len().min(2);
        self.0.read(&mut buffer[..count])
    }
}

fn framed(payload: &[u8]) -> Vec<u8> {
    let mut frame = (payload.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(payload);
    frame
}

fn read(payload: &str) -> io::Result<HubFrame> {
    read_frame(&mut Fragments(Cursor::new(framed(payload.as_bytes()))))
}

fn assert_refused(payload: &str) {
    let error = read(payload).expect_err(payload);
    assert_eq!(error.kind(), ErrorKind::InvalidData, "{payload}");
    assert!(error.get_ref().is_none(), "the error repeats the payload");
}

#[test]
fn the_start_frame_is_the_exact_object_the_hub_reads() {
    let master_key: [u8; 32] = std::array::from_fn(|index| (index as u8) * 8 + 1);
    let mut secret = [0xff; 16];
    secret[0] = 0x09;
    secret[1] = 0xa0;
    let mut written = Vec::new();
    StartFrame::new(&master_key, &secret, None)
        .write_to(&mut written)
        .expect("write to memory");
    let expected = concat!(
        r#"{"masterKey":""#,
        "0109111921293139414951596169717981899199a1a9b1b9c1c9d1d9e1e9f1f9",
        r#"","bootstrapSecret":""#,
        "09a0ffffffffffffffffffffffffffff",
        r#""}"#,
    );
    assert_eq!(expected.len(), 133);
    assert_eq!(written, framed(expected.as_bytes()));
}

// The hub's own test reads exactly this text.
#[test]
fn the_recovery_code_is_a_third_member() {
    let code: [u8; 20] = std::array::from_fn(|index| (index as u8) * 13);
    let mut written = Vec::new();
    StartFrame::new(&[0xab; 32], &[0xcd; 16], Some(&code))
        .write_to(&mut written)
        .expect("write to memory");
    let expected = format!(
        r#"{{"masterKey":"{}","bootstrapSecret":"{}","recoveryCode":"{}"}}"#,
        "ab".repeat(32),
        "cd".repeat(16),
        "000d1a2734414e5b6875828f9ca9b6c3d0ddeaf7",
    );
    assert_eq!(expected.len(), 191);
    assert_eq!(written, framed(expected.as_bytes()));
}

fn from_backup(pin: &str, file: &str) -> Option<StartFrame> {
    let backup = BackupStart {
        recovery_code: &[0xef; 20],
        pin,
        file,
    };
    StartFrame::from_backup(&[0xab; 32], &[0xcd; 16], &backup)
}

#[test]
fn a_start_from_a_backup_has_five_members() {
    let mut written = Vec::new();
    from_backup("052931", "/home/a/B\u{fc}ro/b.dyb")
        .expect("within the hub's limits")
        .write_to(&mut written)
        .expect("write to memory");
    let expected = format!(
        r#"{{"masterKey":"{}","bootstrapSecret":"{}","recoveryCode":"{}","pin":"{}","backupFile":"{}"}}"#,
        "ab".repeat(32),
        "cd".repeat(16),
        "ef".repeat(20),
        "052931",
        "2f686f6d652f612f42c3bc726f2f622e647962",
    );
    assert_eq!(written, framed(expected.as_bytes()));
}

#[test]
fn a_pin_or_a_path_outside_the_hubs_limits_makes_no_frame() {
    let longest = ("7".repeat(64), "p".repeat(4096));
    assert!(from_backup(&longest.0, &longest.1).is_some());
    for pin in ["", "12345", "12345a", "12\"456", " 123456", "\u{663}23456"] {
        assert!(from_backup(pin, "/b.dyb").is_none(), "{pin:?}");
    }
    assert!(from_backup(&"7".repeat(65), "/b.dyb").is_none());
    for file in [String::new(), "p".repeat(4097)] {
        assert!(from_backup("123456", &file).is_none(), "{}", file.len());
    }
}

#[test]
fn the_start_frame_never_grows_while_it_is_written() {
    let mut frames = vec![from_backup("123456", "/a/b.dyb").expect("within the limits")];
    for code in [None, Some(&[7; 20])] {
        frames.push(StartFrame::new(&[1; 32], &[2; 16], code));
    }
    for frame in frames {
        assert_eq!(frame.0.capacity(), frame.0.len());
    }
}

#[test]
fn the_start_frame_never_shows_its_contents() {
    let frame = StartFrame::new(&[0xab; 32], &[0xcd; 16], Some(&[0xef; 20]));
    assert_eq!(format!("{frame:?}"), "StartFrame(..)");
}

#[test]
fn control_frames_are_the_exact_objects_the_hub_reads() {
    let mut written = Vec::new();
    for frame in [ControlFrame::Resumed, ControlFrame::Shutdown] {
        frame.write_to(&mut written).expect("write to memory");
    }
    assert_eq!(
        written,
        b"\0\0\0\x13{\"power\":\"resumed\"}\0\0\0\x11{\"shutdown\":true}"
    );
}

// The hub's own test writes exactly this text for the same port and key hash.
fn ready() -> String {
    let hid = format!("0cdac297491e0980{}", "ab".repeat(24));
    format!(r#"{{"ready":true,"l2Port":47614,"hubId":"DYK-0CDA-C297-491E-0980","hid":"{hid}"}}"#)
}

#[test]
fn reads_the_port_and_the_key_hash_of_a_ready_hub() {
    let mut hid = [0xab; 32];
    hid[..8].copy_from_slice(&[0x0c, 0xda, 0xc2, 0x97, 0x49, 0x1e, 0x09, 0x80]);
    assert_eq!(
        read(&ready()).expect("the hub's own frame"),
        HubFrame::Ready(HubEndpoint { port: 47614, hid })
    );
}

// The hub's own test writes exactly this text too.
#[test]
fn reads_that_the_hub_opens_its_store() {
    let frame = read(r#"{"opening":true}"#).expect("the hub's own frame");
    assert_eq!(frame, HubFrame::Opening);
}

#[test]
fn reads_keep_awake_and_its_release() {
    for (payload, until) in [
        (r#"{"keepAwake":1800000000000}"#, Some(1_800_000_000_000)),
        (r#"{"keepAwake":9007199254740991}"#, Some(MAX_SAFE_INTEGER)),
        (r#"{"keepAwake":0}"#, Some(0)),
        (r#"{"keepAwake":null}"#, None),
    ] {
        assert_eq!(read(payload).expect(payload), HubFrame::KeepAwake(until));
    }
}

#[test]
fn refuses_a_ready_frame_with_a_wrong_member() {
    assert!(read(&ready()).is_ok());
    for (part, wrong) in [
        ("true", "false"),
        ("true", "1"),
        ("true", "null"),
        ("47614", "0"),
        ("47614", "65536"),
        ("47614", "-1"),
        ("47614", "47614.0"),
        ("47614", "\"47614\""),
        ("DYK-0CDA", "DYK-0CDB"),
        ("DYK-0CDA", "DYK-0cda"),
        ("\"DYK-0CDA-C297-491E-0980\"", "null"),
        ("abab\"", "ab\""),
        ("abab\"", "ababab\""),
        ("abab\"", "aBab\""),
        ("abab\"", "ab\u{e9}\""),
        ("abab\"", "abag\""),
        ("\"ready\":true,", ""),
        ("\"l2Port\":47614,", ""),
        ("\"hubId\":\"DYK-0CDA-C297-491E-0980\",", ""),
        ("true", "true,\"ready\":true"),
        ("true", "true,\"keepAwake\":null"),
        ("true", "true,\"address\":\"127.0.0.1\""),
        ("}", "}}"),
        ("}", ""),
    ] {
        let changed = ready().replacen(part, wrong, 1);
        assert_ne!(changed, ready());
        assert_refused(&changed);
    }
}

#[test]
fn refuses_every_other_frame() {
    for payload in [
        "{}",
        "[]",
        "[null]",
        "null",
        " {\"keepAwake\":null}",
        r#"{"keepAwake":-1}"#,
        r#"{"keepAwake":1.5}"#,
        r#"{"keepAwake":9007199254740992}"#,
        r#"{"keepAwake":"1800000000000"}"#,
        r#"{"keepAwake":true}"#,
        r#"{"keepAwake":[null]}"#,
        r#"{"keepAwake":null,"keepAwake":null}"#,
        r#"{"keepAwake":null,"until":1}"#,
        r#"{"keepAwake":null}{"keepAwake":null}"#,
        r#"{"keepawake":null}"#,
        r#"{"opening":false}"#,
        r#"{"opening":null}"#,
        r#"{"opening":1}"#,
        r#"{"opening":[true]}"#,
        r#"{"opening":true,"opening":true}"#,
        r#"{"opening":true,"ready":true}"#,
        r#"{"opening":true,"keepAwake":null}"#,
        r#"{"Opening":true}"#,
        "[true]",
        r#"{"v":1,"type":"stopped"}"#,
        r#"{"shutdown":true}"#,
        "a console line\n",
    ] {
        assert_refused(payload);
    }
}

#[test]
fn refuses_a_length_outside_the_limits_before_reading_on() {
    for length in [0, MAX_FRAME_BYTES + 1, u32::MAX] {
        let mut bytes = length.to_be_bytes().to_vec();
        bytes.extend_from_slice(b"unread");
        let mut stream = Cursor::new(bytes);
        let error = read_frame(&mut stream).expect_err("refuse the length");
        assert_eq!(error.kind(), ErrorKind::InvalidData);
        assert_eq!(stream.position(), 4);
    }
    let mut payload = br#"{"keepAwake":null}"#.to_vec();
    payload.resize(MAX_FRAME_BYTES as usize, b' ');
    let longest = read_frame(&mut framed(&payload).as_slice());
    assert_eq!(longest.expect("the longest"), HubFrame::KeepAwake(None));
}

#[test]
fn reports_a_stream_that_ends_early() {
    let complete = framed(br#"{"keepAwake":null}"#);
    for length in 0..complete.len() {
        let error = read_frame(&mut &complete[..length]).expect_err("a partial frame");
        assert_eq!(error.kind(), ErrorKind::UnexpectedEof);
    }
}

#[test]
fn refuses_text_that_is_not_utf8() {
    let error = read_frame(&mut framed(b"{\"keepAwak\xff\":null}").as_slice())
        .expect_err("refuse the bytes");
    assert_eq!(error.kind(), ErrorKind::InvalidData);
}
