//! The synthetic hub of these tests, in a Node process of its own, and the codes it would show.

use std::{
    env,
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    thread::{self, JoinHandle},
    time::Duration,
};

use draftyak_protocol::{jcs, sign::base64url_encode};
use draftyak_transport::tls::certificate_spki_hash;
use rcgen::{CertificateParams, KeyPair, PKCS_ECDSA_P256_SHA256};
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};

use super::{DEVICE, NOW};

const SCRIPT: &str = include_str!("../fixtures/hub.mjs");
const SECRET: [u8; 16] = [0x5e; 16];
pub const EPOCH: u64 = 3;
/// For a busy computer. Nothing here waits this long unless it fails.
pub const PATIENCE: Duration = Duration::from_secs(60);

/// What a code says.
pub struct Code {
    pub pin: [u8; 32],
    pub addresses: Vec<String>,
    /// Names the hub's window, which works once.
    pub window: u8,
    pub until_ms: u64,
    pub name: String,
}

impl Code {
    /// The code of a hub that nobody runs.
    pub fn of(pin: u8) -> Self {
        Self {
            pin: [pin; 32],
            addresses: vec!["192.0.2.10:7443".into()],
            window: pin,
            until_ms: NOW + 300_000,
            name: "Kitchen hub".into(),
        }
    }

    pub fn text(&self) -> String {
        let pin: String = self.pin.iter().map(|byte| format!("{byte:02x}")).collect();
        let payload = json!({
            "hid": pin, "addr": self.addresses, "pid": base64url_encode(&[self.window; 16]),
            "sec": base64url_encode(&SECRET), "exp": self.until_ms, "name": self.name,
            "role": "device",
        });
        let payload = jcs::canonicalize(&payload).unwrap();
        format!("draftyak-pair:v1:{}", base64url_encode(payload.as_bytes()))
    }
}

/// Fails if any of the code's own text is in `shown`.
#[track_caller]
pub fn assert_without_code(shown: &str) {
    let secret = base64url_encode(&SECRET);
    // The start of every payload in these tests, and of every code.
    let payload = base64url_encode(br#"{"addr":["#);
    for part in [secret.as_str(), &payload, "draftyak-pair:v1:ey"] {
        assert!(!shown.contains(part), "{part} in {shown}");
    }
}

pub struct Hub {
    child: Child,
    events: mpsc::UnboundedReceiver<Value>,
    reader: Option<JoinHandle<()>>,
    pin: [u8; 32],
    pub address: String,
}

impl Hub {
    pub async fn start() -> Self {
        Self::planned("accept", "accept").await
    }

    /// `claim` and `reveal` are "accept", "hang", "drop" or the code of a refusal.
    pub async fn planned(claim: &str, reveal: &str) -> Self {
        let pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        let certificate = CertificateParams::new(vec!["hub.draftyak.invalid".to_owned()])
            .unwrap()
            .self_signed(&pair)
            .unwrap();
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        let node = env::split_paths(&env::var_os("PATH").expect("Node PATH is required"))
            .map(|directory| directory.join(name))
            .find(|candidate| candidate.is_file())
            .expect("native Node is required");
        let mut command = Command::new(node);
        command.env_clear();
        if let Some(root) = env::var_os("SystemRoot") {
            command.env("SystemRoot", root);
        }
        let mut child = command
            .args(["--disable-sigusr1", "--max-old-space-size=128"])
            .args(["--input-type=module", "--eval", SCRIPT])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("synthetic hub starts");
        let stdout = child.stdout.take().unwrap();
        let (send, events) = mpsc::unbounded_channel();
        let reader = thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let _ = send.send(serde_json::from_str(&line).expect("synthetic hub JSON"));
            }
        });
        let mut hub = Self {
            child,
            events,
            reader: Some(reader),
            pin: certificate_spki_hash(certificate.der()).unwrap(),
            address: String::new(),
        };
        let pids: Vec<_> = (0..8).map(|at: u8| base64url_encode(&[at; 16])).collect();
        hub.command(&json!({
            "cert": certificate.pem(), "key": pair.serialize_pem(), "claim": claim,
            "reveal": reveal, "pids": pids, "sec": base64url_encode(&SECRET), "device": DEVICE,
            "epoch": EPOCH,
        }));
        hub.address = format!("127.0.0.1:{}", hub.event("ready").await["port"]);
        hub
    }

    /// The code for one of this hub's windows, numbered from 0 to 7.
    pub fn code(&self, window: u8) -> Code {
        Code {
            pin: self.pin,
            addresses: vec![self.address.clone()],
            window,
            ..Code::of(0)
        }
    }

    pub fn id(&self) -> String {
        draftyak_transport::payload::hub_id(&self.pin)
    }

    fn command(&mut self, value: &Value) {
        let stdin = self.child.stdin.as_mut().unwrap();
        stdin.write_all(format!("{value}\n").as_bytes()).unwrap();
        stdin.flush().unwrap();
    }

    /// What `status` differs in from an unconfirmed device's from now on. `null` forgets the device.
    pub fn answer(&mut self, status: Value) {
        self.command(&json!({ "status": status }));
    }

    /// The next event with this name, passing over the others.
    pub async fn event(&mut self, name: &str) -> Value {
        let next = async {
            loop {
                let event = self.events.recv().await.expect("synthetic hub runs");
                if event["event"] == name {
                    return event;
                }
            }
        };
        timeout(PATIENCE, next)
            .await
            .unwrap_or_else(|_| panic!("the synthetic hub never saw {name}"))
    }

    /// The connections, claims and reveals until now.
    pub async fn counts(&mut self) -> [u64; 3] {
        self.command(&json!({ "count": true }));
        let counts = self.event("counts").await;
        ["connections", "claims", "reveals"].map(|name| counts[name].as_u64().unwrap())
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}
