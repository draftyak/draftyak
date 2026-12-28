//! Frames on the hub's standard streams: a big-endian 32-bit length, then one JSON object.

use std::fmt;
use std::io::{self, ErrorKind, Read, Write};
use std::ops::RangeInclusive;

use serde::Deserialize;
use zeroize::Zeroizing;

const MAX_FRAME_BYTES: u32 = 4096;
// The largest integer that the hub's numbers hold exactly.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
/// The hub's own limits for a start from a backup (`apps/hub/src/kernel/sidecar-frame.ts`).
const PIN_DIGITS: RangeInclusive<usize> = 6..=64;
const PATH_BYTES: RangeInclusive<usize> = 1..=4096;
const RESUMED: &[u8] = br#"{"power":"resumed"}"#;
const SHUTDOWN: &[u8] = br#"{"shutdown":true}"#;

/// The first frame of every start. It holds the key material, so it is wiped when dropped.
pub struct StartFrame(Zeroizing<Vec<u8>>);

/// What a start that makes the hub from a backup needs besides the two keys.
pub struct BackupStart<'a> {
    pub recovery_code: &'a [u8; 20],
    /// The restored hub's new PIN.
    pub pin: &'a str,
    /// The path of the backup file.
    pub file: &'a str,
}

/// How a member of the start frame is written. Neither form needs escaping.
enum Value<'a> {
    LowerHex(&'a [u8]),
    Digits(&'a str),
}

impl Value<'_> {
    fn len(&self) -> usize {
        match self {
            Self::LowerHex(bytes) => 2 * bytes.len(),
            Self::Digits(digits) => digits.len(),
        }
    }
}

impl StartFrame {
    /// The recovery code goes along, always the same one, until the hub has an owner.
    pub fn new(
        master_key: &[u8; 32],
        bootstrap_secret: &[u8; 16],
        recovery_code: Option<&[u8; 20]>,
    ) -> Self {
        let mut members = vec![
            ("masterKey", Value::LowerHex(master_key)),
            ("bootstrapSecret", Value::LowerHex(bootstrap_secret)),
        ];
        members.extend(recovery_code.map(|code| ("recoveryCode", Value::LowerHex(code))));
        Self::of(&members)
    }

    /// The start that makes a hub in an empty data folder. `master_key` is the backup's own. `None`
    /// if the hub would refuse the PIN or the length of the path.
    pub fn from_backup(
        master_key: &[u8; 32],
        bootstrap_secret: &[u8; 16],
        backup: &BackupStart<'_>,
    ) -> Option<Self> {
        let digits = backup.pin.bytes().all(|byte| byte.is_ascii_digit());
        if !digits
            || !PIN_DIGITS.contains(&backup.pin.len())
            || !PATH_BYTES.contains(&backup.file.len())
        {
            return None;
        }
        Some(Self::of(&[
            ("masterKey", Value::LowerHex(master_key)),
            ("bootstrapSecret", Value::LowerHex(bootstrap_secret)),
            ("recoveryCode", Value::LowerHex(backup.recovery_code)),
            ("pin", Value::Digits(backup.pin)),
            ("backupFile", Value::LowerHex(backup.file.as_bytes())),
        ]))
    }

    fn of(members: &[(&str, Value<'_>)]) -> Self {
        // `"name":"value"` and a comma or the last brace, after the first brace.
        let member = |(name, value): &(&str, Value<'_>)| name.len() + value.len() + 6;
        let length = 1 + members.iter().map(member).sum::<usize>();
        // Reserved up front, because growing would leave a copy behind.
        let mut frame = Zeroizing::new(Vec::with_capacity(4 + length));
        frame.extend_from_slice(&(length as u32).to_be_bytes());
        for (at, (name, value)) in members.iter().enumerate() {
            frame.extend_from_slice(if at == 0 { b"{\"" } else { b",\"" });
            frame.extend_from_slice(name.as_bytes());
            frame.extend_from_slice(b"\":\"");
            match value {
                Value::LowerHex(bytes) => push_lower_hex(&mut frame, bytes),
                Value::Digits(digits) => frame.extend_from_slice(digits.as_bytes()),
            }
            frame.push(b'"');
        }
        frame.push(b'}');
        Self(frame)
    }

    pub fn write_to(&self, stream: &mut impl Write) -> io::Result<()> {
        stream.write_all(&self.0)?;
        stream.flush()
    }
}

impl fmt::Debug for StartFrame {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("StartFrame(..)")
    }
}

// Computes each digit, so the time taken doesn't depend on the key.
fn push_lower_hex(text: &mut Vec<u8>, bytes: &[u8]) {
    let digit = |value: u8| {
        let value = i16::from(value);
        (value + 0x30 + (((9 - value) >> 8) & 0x27)) as u8
    };
    for byte in bytes {
        text.push(digit(byte >> 4));
        text.push(digit(byte & 0x0f));
    }
}

/// What the app may send after the start frame.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ControlFrame {
    /// The computer woke up.
    Resumed,
    Shutdown,
}

impl ControlFrame {
    pub fn write_to(self, stream: &mut impl Write) -> io::Result<()> {
        let payload = match self {
            Self::Resumed => RESUMED,
            Self::Shutdown => SHUTDOWN,
        };
        let mut frame = Vec::with_capacity(4 + payload.len());
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.extend_from_slice(payload);
        stream.write_all(&frame)?;
        stream.flush()
    }
}

/// Where the hub listens on `127.0.0.1`, and the SHA-256 of the public key it has to prove there.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HubEndpoint {
    pub port: u16,
    pub hid: [u8; 32],
}

/// What the hub tells the app.
#[derive(Debug, Eq, PartialEq)]
pub enum HubFrame {
    /// The hub has its start frame and opens its store next. It can be silent for minutes then.
    Opening,
    /// The hub's store is open, and it listens.
    Ready(HubEndpoint),
    /// Keep the computer awake until this time in milliseconds since 1970, or let it sleep.
    KeepAwake(Option<u64>),
}

/// Reads one frame. The length is checked before anything else is read or stored.
pub fn read_frame(stream: &mut impl Read) -> io::Result<HubFrame> {
    let mut length = [0; 4];
    stream.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length);
    if !(1..=MAX_FRAME_BYTES).contains(&length) {
        return Err(ErrorKind::InvalidData.into());
    }
    let mut payload = vec![0; length as usize];
    stream.read_exact(&mut payload)?;
    parse(&payload).ok_or_else(|| ErrorKind::InvalidData.into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Opening {
    opening: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Ready {
    ready: bool,
    l2_port: u16,
    hub_id: String,
    hid: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct KeepAwake {
    // Named, because a missing member would otherwise count as null.
    #[serde(deserialize_with = "Option::deserialize")]
    keep_awake: Option<u64>,
}

fn parse(payload: &[u8]) -> Option<HubFrame> {
    // The derived types would also take an array of their members.
    if payload.first() != Some(&b'{') {
        return None;
    }
    if let Ok(KeepAwake { keep_awake }) = serde_json::from_slice(payload) {
        let exact = keep_awake.is_none_or(|until| until <= MAX_SAFE_INTEGER);
        return exact.then_some(HubFrame::KeepAwake(keep_awake));
    }
    if let Ok(Opening { opening }) = serde_json::from_slice(payload) {
        return opening.then_some(HubFrame::Opening);
    }
    let frame: Ready = serde_json::from_slice(payload).ok()?;
    let hid = key_hash(&frame.hid)?;
    let known = frame.ready && frame.l2_port != 0 && frame.hub_id == display_id(&frame.hid);
    known.then_some(HubFrame::Ready(HubEndpoint {
        port: frame.l2_port,
        hid,
    }))
}

fn key_hash(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let digit = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    };
    let mut hash = [0; 32];
    for (byte, pair) in hash.iter_mut().zip(hex.as_bytes().chunks(2)) {
        *byte = (digit(pair[0])? << 4) | digit(pair[1])?;
    }
    Some(hash)
}

// The hub's name on both screens: the first 64 bits of its key hash.
fn display_id(hid: &str) -> String {
    let groups = [&hid[..4], &hid[4..8], &hid[8..12], &hid[12..16]];
    format!("DYK-{}", groups.join("-").to_ascii_uppercase())
}

#[cfg(test)]
#[path = "wire/tests.rs"]
mod tests;
