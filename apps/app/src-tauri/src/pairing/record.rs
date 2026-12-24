//! What a pairing leaves in the profile's folder: which codes were used, so that none is claimed
//! from twice, and the device that waits for its hub, so that a restart doesn't lose it. No code,
//! secret or compared number is ever written here.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
};

use draftyak_desktop_pairing::SpentCode;
use draftyak_protocol::sign::{base64url_decode, base64url_encode};
use draftyak_transport::key_store::HubPairing;
use serde::{Deserialize, Serialize};

pub(super) const FILE: &str = "pairing.json";
const LONGEST_FILE: usize = 64 * 1024;
/// How long a hub keeps the window of a code open.
const CODE_LIFE_MS: u64 = 300_000;

/// This device after its owner compared the numbers, until the hub says that it confirmed it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Waiting {
    pub hub_pin: [u8; 32],
    pub pairing: HubPairing,
    /// After this the hub no longer confirms, so its "not yet" is final.
    pub until_ms: u64,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct Kept {
    pub floor_ms: u64,
    pub spent: Vec<SpentCode>,
    pub waiting: Option<Waiting>,
}

impl Kept {
    /// Which codes were used isn't known, so no code that was made until now counts any more.
    pub fn unknown(now_ms: u64) -> Self {
        Self {
            floor_ms: now_ms.saturating_add(CODE_LIFE_MS + 1),
            ..Self::default()
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireSpent {
    window: String,
    until_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireWaiting {
    hub: String,
    device: String,
    epoch: u64,
    addresses: Vec<String>,
    until_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Wire {
    v: u8,
    floor_ms: u64,
    spent: Vec<WireSpent>,
    waiting: Option<WireWaiting>,
}

fn fixed<const N: usize>(text: &str) -> Option<[u8; N]> {
    base64url_decode(text)?.try_into().ok()
}

fn encode(kept: &Kept) -> Option<Vec<u8>> {
    let wire = Wire {
        v: 1,
        floor_ms: kept.floor_ms,
        spent: kept
            .spent
            .iter()
            .map(|code| WireSpent {
                window: base64url_encode(&code.window_id()),
                until_ms: code.expires_at_ms(),
            })
            .collect(),
        waiting: kept.waiting.as_ref().map(|waiting| WireWaiting {
            hub: base64url_encode(&waiting.hub_pin),
            device: waiting.pairing.device_id().to_owned(),
            epoch: waiting.pairing.epoch(),
            addresses: waiting.pairing.addresses().to_vec(),
            until_ms: waiting.until_ms,
        }),
    };
    serde_json::to_vec(&wire)
        .ok()
        .filter(|bytes| bytes.len() <= LONGEST_FILE)
}

fn decode(bytes: &[u8]) -> Option<Kept> {
    let wire: Wire = serde_json::from_slice(bytes).ok()?;
    if wire.v != 1 {
        return None;
    }
    let spent = |code: &WireSpent| Some(SpentCode::new(fixed(&code.window)?, code.until_ms));
    let waiting = match &wire.waiting {
        None => None,
        Some(waiting) => Some(Waiting {
            hub_pin: fixed(&waiting.hub)?,
            pairing: HubPairing::new(&waiting.device, waiting.epoch, &waiting.addresses).ok()?,
            until_ms: waiting.until_ms,
        }),
    };
    Some(Kept {
        floor_ms: wire.floor_ms,
        spent: wire.spent.iter().map(spent).collect::<Option<_>>()?,
        waiting,
    })
}

/// The record's file. Its calls wait on the disk, so async callers keep them off the runtime.
pub(super) struct Records {
    path: PathBuf,
    /// The number of the last state written.
    written: Mutex<u64>,
}

impl Records {
    pub fn new(folder: &Path) -> Self {
        Self {
            path: folder.join(FILE),
            written: Mutex::new(0),
        }
    }

    pub fn read(&self, now_ms: u64) -> Kept {
        match self.bytes() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Kept::default(),
            read => read
                .ok()
                .and_then(|bytes| decode(&bytes))
                .unwrap_or_else(|| Kept::unknown(now_ms)),
        }
    }

    fn bytes(&self) -> io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        File::open(&self.path)?
            .take(LONGEST_FILE as u64 + 1)
            .read_to_end(&mut bytes)?;
        Ok(bytes)
    }

    /// Replaces the file in one step and returns once the disk has it. States carry rising
    /// numbers: one that comes late, after a newer one, is left out.
    pub fn write(&self, number: u64, kept: &Kept) -> io::Result<()> {
        let mut written = self.written.lock().unwrap_or_else(PoisonError::into_inner);
        if number <= *written {
            return Ok(());
        }
        let bytes = encode(kept).ok_or(io::ErrorKind::InvalidData)?;
        let draft = self.path.with_extension("json-new");
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&draft)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&draft, &self.path)?;
        #[cfg(unix)]
        if let Some(folder) = self.path.parent() {
            File::open(folder)?.sync_all()?;
        }
        *written = number;
        Ok(())
    }
}
