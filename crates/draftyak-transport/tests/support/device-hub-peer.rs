//! An owned Node process that plays the hub's side of the device API from a fixed script.
#![allow(dead_code)]

use std::{
    env,
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use draftyak_transport::key_store::HubKeyRotation;
use rcgen::{CertificateParams, KeyPair, PKCS_ECDSA_P256_SHA256, PublicKeyData, SigningKey};
use serde_json::{Value, json};

const SCRIPT: &str = include_str!("../fixtures/device-hub-peer.mjs");

/// A hub identity that can sign its own rotation notices and serve any number of times.
pub struct HubKey {
    pair: KeyPair,
    certificate: String,
    pin: [u8; 32],
}
impl HubKey {
    pub fn new() -> Self {
        let pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        let certificate = CertificateParams::new(vec!["hub.draftyak.invalid".to_owned()])
            .unwrap()
            .self_signed(&pair)
            .unwrap();
        Self {
            pin: draftyak_transport::tls::certificate_spki_hash(certificate.der()).unwrap(),
            certificate: certificate.pem(),
            pair,
        }
    }
    pub fn pin(&self) -> [u8; 32] {
        self.pin
    }
    /// The notice a real hub signs with this key when `successor` takes over.
    pub fn rotation(&self, epoch: u64, successor: &Self) -> HubKeyRotation {
        let spki = |key: &Self| base64url(&key.pair.subject_public_key_info());
        let statement = format!(
            r#"{{"epoch":{epoch},"hub":"{}","iat":1792342800000,"keyUse":"identity","newKey":"{}","v":1}}"#,
            hex(&self.pin),
            spki(successor)
        );
        let input = format!("draftyak/v1/hub-key-rotate.v1\n{statement}");
        let signature = self.pair.sign(input.as_bytes()).unwrap();
        HubKeyRotation::new(
            &spki(self),
            statement.as_bytes(),
            &base64url(&joined(&signature)),
        )
        .unwrap()
    }
    /// Serves `script` to the client whose certificate hash is `allowed`, one step a connection.
    pub fn serve(&self, allowed: [u8; 32], script: Value) -> Hub {
        self.serve_on(0, allowed, script)
    }
    pub fn serve_on(&self, port: u16, allowed: [u8; 32], script: Value) -> Hub {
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
        let (send, output) = mpsc::channel();
        let reader = thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let value = serde_json::from_str(&line).expect("synthetic hub JSON");
                if send.send(value).is_err() {
                    return;
                }
            }
        });
        let mut hub = Hub {
            child,
            output,
            reader: Some(reader),
            stopped: false,
            address: String::new(),
        };
        hub.command(
            &json!({"allowed": hex(&allowed), "cert": self.certificate, "port": port,
                "key": self.pair.serialize_pem(), "script": script})
            .to_string(),
        );
        hub.address = format!("127.0.0.1:{}", hub.event("ready")["port"]);
        hub
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn base64url(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    bytes
        .chunks(3)
        .flat_map(|chunk| {
            let bits = (0..3).fold(0, |bits, at| {
                (bits << 8) | usize::from(chunk.get(at).copied().unwrap_or(0))
            });
            (0..=chunk.len()).map(move |at| char::from(DIGITS[(bits >> (18 - 6 * at)) & 63]))
        })
        .collect()
}
/// The 64-byte r and s of a DER-encoded signature.
fn joined(der: &[u8]) -> Vec<u8> {
    let r = usize::from(der[3]);
    let (r, s) = (&der[4..4 + r], &der[6 + r..]);
    [r, s]
        .iter()
        .flat_map(|part| {
            let part = &part[part.len().saturating_sub(32)..];
            vec![0; 32 - part.len()].into_iter().chain(part.to_vec())
        })
        .collect()
}

#[derive(Debug, Eq, PartialEq)]
pub struct Seen {
    pub accepted: u64,
    pub rejected: u64,
    pub requests: u64,
    pub unexpected: u64,
}
pub struct Hub {
    child: Child,
    output: Receiver<Value>,
    reader: Option<JoinHandle<()>>,
    stopped: bool,
    pub address: String,
}
impl Hub {
    fn command(&mut self, line: &str) {
        let stdin = self.child.stdin.as_mut().unwrap();
        stdin.write_all(format!("{line}\n").as_bytes()).unwrap();
        stdin.flush().unwrap();
    }
    /// The next observation named `expected`, passing over the others.
    pub fn event(&self, expected: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let value = self
                .output
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|_| panic!("the synthetic hub never saw {expected}"));
            assert_ne!(
                value["event"], "refused",
                "the hub refuses this client: {value}"
            );
            if value["event"] == expected {
                return value;
            }
        }
    }
    /// Ends every open connection without a close, as a stopped hub does.
    pub fn drop_connections(&mut self) {
        self.command("drop");
    }
    pub fn stop(mut self) -> Seen {
        self.command("stop");
        let row = self.event("stopped");
        let count = |name: &str| row[name].as_u64().unwrap();
        let seen = Seen {
            accepted: count("accepted"),
            rejected: count("rejected"),
            requests: count("requests"),
            unexpected: count("unexpected"),
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "synthetic hub shutdown deadline");
            thread::sleep(Duration::from_millis(10));
        }
        self.stopped = true;
        seen
    }
}
impl Drop for Hub {
    fn drop(&mut self) {
        if !self.stopped {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}
