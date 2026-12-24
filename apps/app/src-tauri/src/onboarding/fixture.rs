//! A synthetic hub, two credential stores and a profile folder for the first run.

use std::{
    fs,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use draftyak_protocol::statements::pair_confirm::ConfirmationPreset;
use draftyak_transport::key_store::testing::TestStore;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{recovery::RecoveryKeeper, setup::Tools};
use crate::{
    approval::panel::{Next, Panel, Press},
    autostart::{
        Autostart, Entry,
        tests::{Fake, Folder, autostart},
    },
    transport_adapter::{
        HubClient,
        tests::{DEVICE, PROFILE, hub::Hub, hub::HubKey, opened, paired},
    },
};

pub const CODES: &str = "dytest-recovery";
/// The code of the hub's own test vector, and how a person reads it.
pub const VECTOR: &str =
    include_str!("../../../../hub/test/recovery/fixtures/recovery-capsule-v1.json");

pub fn vector_code() -> ([u8; 20], Vec<String>) {
    let vector: Value = serde_json::from_str(VECTOR).unwrap();
    let hex = vector["codeHex"].as_str().unwrap();
    let bytes = std::array::from_fn(|at| u8::from_str_radix(&hex[2 * at..][..2], 16).unwrap());
    let groups = vector["recoveryCode"].as_str().unwrap().split('-');
    (bytes, groups.map(str::to_owned).collect())
}

/// A profile whose hub took the vector's code at its first start and has no owner yet.
pub struct Scene {
    pub devices: TestStore,
    pub codes: TestStore,
    pub folder: Folder,
    pub entry: Fake,
    pub restarts: Arc<AtomicUsize>,
    autostart: Arc<Autostart>,
    _chosen: Folder,
}

impl Scene {
    pub fn new() -> Self {
        let (autostart, entry, chosen) = autostart(Entry::Missing);
        let scene = Self {
            devices: TestStore::new(),
            codes: TestStore::new(),
            folder: Folder::new(),
            entry,
            restarts: Arc::default(),
            autostart: Arc::new(autostart),
            _chosen: chosen,
        };
        scene.keep(1, &vector_code().0);
        scene.hub_file(94);
        scene
    }
    pub fn keep(&self, stage: u8, code: &[u8]) {
        let record = [&[stage], code].concat();
        self.codes.replace_record(CODES, &record).unwrap();
    }
    pub fn kept(&self) -> Option<Vec<u8>> {
        let record = self.codes.record(CODES).unwrap();
        record.map(|bytes| bytes.to_vec())
    }
    /// What the hub makes from the code.
    pub fn hub_file(&self, length: usize) {
        fs::write(self.folder.join("mk.recovery"), vec![0; length]).unwrap();
    }
    pub fn keeper(&self) -> Arc<RecoveryKeeper> {
        let (codes, folder) = (self.codes.clone(), self.folder.join(""));
        Arc::new(RecoveryKeeper::new(
            move || codes.open_recovery_code(CODES),
            move || Some(folder.clone()),
        ))
    }
    pub async fn client(&self, script: Value) -> (Arc<HubClient>, Hub) {
        let (hub, _) = paired(&self.devices, PROFILE, &HubKey::new(), script).await;
        let trust = opened(&self.devices, PROFILE).await;
        (Arc::new(HubClient::new(trust)), hub)
    }
    pub fn tools(&self, client: Arc<HubClient>) -> Tools {
        let restarts = self.restarts.clone();
        Tools {
            client,
            autostart: Some(self.autostart.clone()),
            recovery: self.keeper(),
            restart: Arc::new(move || {
                restarts.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
        }
    }
    pub fn autostart(&self) -> Arc<Autostart> {
        self.autostart.clone()
    }
}

/// The hub's answer about this computer, also to the first PIN.
pub fn standing(confirmed: bool) -> Value {
    let capabilities = if confirmed {
        json!(ConfirmationPreset::Desktop.capabilities())
    } else {
        json!([])
    };
    let status = json!({
        "capabilities": capabilities, "confirmed": confirmed, "deviceId": DEVICE, "epoch": 3,
        "testUpstreams": false,
    });
    json!({ "text": status.to_string() })
}
pub fn refusal(status: u16, code: &str) -> Value {
    json!({ "status": status, "text": json!({ "code": code }).to_string() })
}

pub fn press(action: &str, typed: &[(&str, &str)], checks: &[(&str, bool)]) -> Press {
    let typed = typed.iter();
    let checks = checks.iter();
    Press {
        action: action.into(),
        typed: typed
            .map(|(name, text)| ((*name).into(), Zeroizing::new((*text).into())))
            .collect(),
        checks: checks.map(|(name, on)| ((*name).into(), *on)).collect(),
    }
}
pub fn shown(panel: &dyn Panel) -> Value {
    serde_json::to_value(panel.form()).unwrap()
}
#[track_caller]
pub fn again(next: Next) {
    assert!(matches!(next, Next::Again), "the panel must stay");
}
#[track_caller]
pub fn closed(next: Next) {
    assert!(matches!(next, Next::Close), "the panel must close");
}
#[track_caller]
pub fn followed(next: Next) -> Box<dyn Panel> {
    match next {
        Next::Open(panel) => panel,
        _ => panic!("another panel must follow"),
    }
}
