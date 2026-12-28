//! The start of a backup and the key capsule in it, as the hub writes them. With its recovery code
//! a capsule gives back the hub's master key. Nothing here opens a file.
#![forbid(unsafe_code)]

use ring::{aead, hkdf};
use zeroize::Zeroizing;

/// What a backup has before the image of its store.
pub const HEADER_BYTES: usize = 208;
/// A recovery code as people read it: eight groups of four signs with hyphens between them.
pub const CODE_TEXT_BYTES: usize = 39;
pub const CODE_BYTES: usize = 20;
pub const KEY_BYTES: usize = 32;

const FORMAT: [u8; 4] = *b"DYBA";
const VERSION: u8 = 1;
const LENGTH_AT: usize = 5;
const CAPSULE_AT: usize = 45;
const BINDING_AT: usize = CAPSULE_AT + CAPSULE_BYTES;
const BINDING: [u8; 5] = *b"DYRB\x01";
/// The hub counts a file's bytes in a JavaScript number.
const MOST_IMAGE_BYTES: u64 = (1 << 53) - 1;

const CAPSULE: [u8; 18] = *b"draftyak-recovery\x01";
const SALT_AT: usize = CAPSULE.len();
const NONCE_AT: usize = SALT_AT + 16;
const SEALED_AT: usize = NONCE_AT + aead::NONCE_LEN;
const SEALED_BYTES: usize = KEY_BYTES + 16;
const CAPSULE_BYTES: usize = SEALED_AT + SEALED_BYTES;
const WRAPPING: &[u8] = b"draftyak/v1/recovery";

/// Why these bytes don't begin a backup that this version reads.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HeaderError {
    NotABackup,
    /// A later version of DraftYak made it.
    Later,
}

/// The start of a backup. That it has the right form doesn't say that the rest of the file is whole.
pub struct BackupHeader {
    image_bytes: u64,
    capsule: [u8; CAPSULE_BYTES],
}

impl BackupHeader {
    /// Reads a file's first [`HEADER_BYTES`]. A later format is told from its first five.
    pub fn read(bytes: &[u8]) -> Result<Self, HeaderError> {
        match bytes.split_first_chunk() {
            Some((&FORMAT, [VERSION, ..])) => {}
            Some((&FORMAT, [version, ..])) if *version > VERSION => return Err(HeaderError::Later),
            _ => return Err(HeaderError::NotABackup),
        }
        let bytes: &[u8; HEADER_BYTES] = bytes.try_into().map_err(|_| HeaderError::NotABackup)?;
        let image_bytes = u64::from_be_bytes(field(bytes, LENGTH_AT));
        let capsule: [u8; CAPSULE_BYTES] = field(bytes, CAPSULE_AT);
        if !(1..=MOST_IMAGE_BYTES).contains(&image_bytes)
            || !capsule.starts_with(&CAPSULE)
            || !bytes[BINDING_AT..].starts_with(&BINDING)
        {
            return Err(HeaderError::NotABackup);
        }
        Ok(Self {
            image_bytes,
            capsule,
        })
    }

    /// How long the whole file is.
    pub fn file_bytes(&self) -> u64 {
        HEADER_BYTES as u64 + self.image_bytes
    }

    /// The master key of the hub that made this backup. Another code and a changed capsule both
    /// give nothing.
    pub fn master_key(&self, code: &[u8; CODE_BYTES]) -> Option<Zeroizing<[u8; KEY_BYTES]>> {
        let salt = &self.capsule[SALT_AT..NONCE_AT];
        let wrapping = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(code);
        let wrapping = wrapping.expand(&[WRAPPING], &aead::AES_256_GCM).ok()?;
        let wrapping = aead::LessSafeKey::new(wrapping.into());
        let nonce = aead::Nonce::assume_unique_for_key(field(&self.capsule, NONCE_AT));
        let mut sealed = Zeroizing::new(field::<SEALED_BYTES>(&self.capsule, SEALED_AT));
        let opened = wrapping
            .open_in_place(nonce, aead::Aad::from(CAPSULE), sealed.as_mut_slice())
            .ok()?;
        let mut key = Zeroizing::new([0_u8; KEY_BYTES]);
        key.copy_from_slice(opened);
        Some(key)
    }
}

fn field<const LENGTH: usize>(bytes: &[u8], at: usize) -> [u8; LENGTH] {
    let mut field = [0; LENGTH];
    field.copy_from_slice(&bytes[at..at + LENGTH]);
    field
}

/// The bytes of a recovery code that somebody typed. Capitals or not is all the same, and so are
/// hyphens and spaces. The hub's own parser takes hyphens only where it writes them.
pub fn parse_code(text: &str) -> Option<Zeroizing<[u8; CODE_BYTES]>> {
    let mut code = Zeroizing::new([0_u8; CODE_BYTES]);
    let mut bit = 0;
    for sign in text.bytes().filter(|sign| !matches!(sign, b'-' | b' ')) {
        let value = match sign.to_ascii_uppercase() {
            letter @ b'A'..=b'Z' => letter - b'A',
            digit @ b'2'..=b'7' => digit - b'2' + 26,
            _ => return None,
        };
        if bit == CODE_BYTES * 8 {
            return None;
        }
        let [here, next] = (u16::from(value) << (11 - bit % 8)).to_be_bytes();
        code[bit / 8] |= here;
        if bit % 8 > 3 {
            code[bit / 8 + 1] |= next;
        }
        bit += 5;
    }
    (bit == CODE_BYTES * 8).then_some(code)
}
