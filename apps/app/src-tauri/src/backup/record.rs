//! When this computer last saved a backup of its hub, kept in the profile's own folder. It only
//! feeds the reminder, so a record that can't be read counts as none.

use std::{
    fs::{self, File},
    io::{self, ErrorKind, Read, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};

use super::private_file;

const FILE: &str = "last-backup.json";
const DRAFT: &str = "last-backup.json.new";
const VERSION: u8 = 1;
const MAX_BYTES: u64 = 256;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Record {
    v: u8,
    /// The pin of the hub's key. A backup of another hub doesn't count for this one.
    hub: String,
    /// In milliseconds since 1970.
    at: i64,
}

pub fn last(folder: &Path, hub: &str) -> Option<i64> {
    let path = folder.join(FILE);
    let found = fs::symlink_metadata(&path).ok()?;
    if !found.is_file() {
        return None;
    }
    let mut content = Vec::new();
    let file = File::open(&path).ok()?;
    file.take(MAX_BYTES).read_to_end(&mut content).ok()?;
    let record: Record = serde_json::from_slice(&content).ok()?;
    (record.v == VERSION && record.hub == hub && record.at > 0).then_some(record.at)
}

pub fn note(folder: &Path, hub: &str, at: i64) -> io::Result<()> {
    let draft = folder.join(DRAFT);
    // An interrupted save may have left one.
    match fs::remove_file(&draft) {
        Err(error) if error.kind() != ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let record = Record {
        v: VERSION,
        hub: hub.to_owned(),
        at,
    };
    let mut file = private_file(&draft)?;
    file.write_all(&serde_json::to_vec(&record)?)?;
    file.settle()?;
    drop(file);
    fs::rename(draft, folder.join(FILE))
}
