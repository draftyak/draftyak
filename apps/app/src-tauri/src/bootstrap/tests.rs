//! Pairs real keys over real pinned connections with a small hub in `tests/bootstrap/hub.mjs`.

use std::{
    env,
    io::{BufRead, BufReader, Lines, Write},
    net::TcpListener,
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
};

use draftyak_transport::{key_store::testing::TestStore, tls::certificate_spki_hash};
use rcgen::{CertificateParams, KeyPair, PKCS_ECDSA_P256_SHA256};
use serde::Deserialize;
use serde_json::{Value, json};

use super::*;
use crate::transport_adapter::tests::{DEVICE, PROFILE, opened};

pub(crate) mod bundled_hub;

const SOON: Duration = Duration::from_millis(10);
const PATIENCE: Duration = Duration::from_secs(120);

/// What the hub counted, and the devices it knows.
#[derive(Debug, Default, Deserialize, Eq, PartialEq)]
struct Seen {
    claims: u32,
    reveals: u32,
    statuses: u32,
    devices: Vec<String>,
}

struct Hub {
    process: Child,
    answers: Lines<BufReader<ChildStdout>>,
    endpoint: HubEndpoint,
}
impl Hub {
    fn start(secret: &LaunchSecret) -> Self {
        let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        let certificate = CertificateParams::new(vec!["hub.draftyak.invalid".to_owned()])
            .unwrap()
            .self_signed(&key)
            .unwrap();
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        let node = env::split_paths(&env::var_os("PATH").unwrap())
            .map(|folder| folder.join(name))
            .find(|file| file.is_file())
            .expect("Node.js on the search path");
        let mut process = Command::new(node)
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/bootstrap/hub.mjs"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let answers = BufReader::new(process.stdout.take().unwrap()).lines();
        let hid = certificate_spki_hash(certificate.der()).unwrap();
        let endpoint = HubEndpoint { port: 0, hid };
        let mut hub = Self {
            process,
            answers,
            endpoint,
        };
        let ready = hub.tell(json!({
            "do": "start", "secret": hex(secret),
            "cert": certificate.pem(), "key": key.serialize_pem(),
        }));
        hub.endpoint.port = ready["port"].as_u64().unwrap().try_into().unwrap();
        hub
    }
    fn tell(&mut self, command: Value) -> Value {
        writeln!(self.process.stdin.as_mut().unwrap(), "{command}").unwrap();
        let answer = self.answers.next().expect("the hub answers").unwrap();
        serde_json::from_str(&answer).unwrap()
    }
    /// Starts it again on the same data, with the secret of the app that runs it now.
    fn restart(&mut self, secret: &LaunchSecret) {
        self.tell(json!({ "do": "restart", "secret": hex(secret) }));
    }
    fn close_window(&mut self) {
        self.tell(json!({ "do": "close" }));
    }
    fn faults(&mut self, names: &[&str]) {
        self.tell(json!({ "do": "faults", "names": names }));
    }
    fn seen(&mut self) -> Seen {
        serde_json::from_value(self.tell(json!({ "do": "seen" }))).unwrap()
    }
    async fn knows_a_device(&mut self) {
        let known = async {
            while self.seen().devices.is_empty() {
                tokio::time::sleep(SOON).await;
            }
        };
        let known = tokio::time::timeout(PATIENCE, known).await;
        known.expect("the hub records a device");
    }
}
impl Drop for Hub {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

fn hex(secret: &LaunchSecret) -> String {
    let digits = secret.bytes().iter().map(|byte| format!("{byte:02x}"));
    digits.collect()
}

/// One launch of the app. The credential store outlives it.
pub(crate) struct App {
    secret: LaunchSecret,
    on_ready: OnReady,
    pub(crate) client: Arc<HubClient>,
}
impl App {
    async fn launch(records: &TestStore, profile: &str) -> Self {
        let secret = LaunchSecret::random().unwrap();
        Self {
            on_ready: on_ready(secret.clone()),
            client: Arc::new(HubClient::new(opened(records, profile).await)),
            secret,
        }
    }
    pub(crate) async fn ready(&self, hub: HubEndpoint) -> Result<(), &'static str> {
        (self.on_ready)(hub, self.client.clone()).await
    }
    /// The stored device: its ID at the hub and the hash of its certificate's key.
    pub(crate) fn device(&self) -> (String, [u8; 32]) {
        let paired = self.client.trust().admit().unwrap();
        let device = paired.hub().pairing().device_id().to_owned();
        (device, paired.hub().identity().transport_spki_hash())
    }
    fn is_unpaired(&self) -> bool {
        self.client.trust().standing() == HubStanding::Unpaired
    }
}

fn stored(records: &TestStore) -> Vec<u8> {
    records.record(PROFILE).unwrap().unwrap().to_vec()
}

#[tokio::test]
async fn the_first_start_pairs_and_every_later_one_keeps_the_device() {
    let records = TestStore::new();
    let app = App::launch(&records, PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    app.ready(hub.endpoint).await.unwrap();
    let (device, record) = (app.device(), stored(&records));
    let first = hub.seen();
    assert_eq!((first.claims, first.reveals, first.statuses), (1, 1, 0));
    assert_eq!(first.devices, [device.0.as_str()]);

    hub.restart(&app.secret);
    app.ready(hub.endpoint).await.unwrap();
    let next = App::launch(&records, PROFILE).await;
    hub.restart(&next.secret);
    next.ready(hub.endpoint).await.unwrap();
    assert!(next.device() == device);
    assert!(stored(&records) == record, "the record changed");
    assert_eq!(hub.seen(), first, "a paired computer asked again");
}

#[tokio::test]
async fn a_paired_computer_refuses_another_hub() {
    let records = TestStore::new();
    let app = App::launch(&records, PROFILE).await;
    let hub = Hub::start(&app.secret);
    app.ready(hub.endpoint).await.unwrap();
    let record = stored(&records);

    let mut other = Hub::start(&app.secret);
    assert_eq!(
        app.ready(other.endpoint).await,
        Err("HUB_IDENTITY_MISMATCH")
    );
    // The same first 64 bits give both the same display ID.
    let mut lookalike = hub.endpoint;
    lookalike.hid[31] ^= 1;
    assert_eq!(app.ready(lookalike).await, Err("HUB_IDENTITY_MISMATCH"));
    assert_eq!(other.seen(), Seen::default());
    assert!(stored(&records) == record, "the record changed");
    app.ready(hub.endpoint).await.unwrap();
}

#[tokio::test]
async fn nothing_is_claimed_where_the_announced_key_does_not_answer() {
    let app = App::launch(&TestStore::new(), PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    let unused = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = unused.local_addr().unwrap().port();
    drop(unused);
    for endpoint in [
        HubEndpoint {
            hid: [7; 32],
            ..hub.endpoint
        },
        HubEndpoint {
            port,
            ..hub.endpoint
        },
    ] {
        assert_eq!(app.ready(endpoint).await, Err("HUB_UNREACHABLE"));
        assert!(app.is_unpaired());
    }
    assert_eq!(hub.seen(), Seen::default());
    app.ready(hub.endpoint).await.unwrap();
}

#[tokio::test]
async fn a_claim_whose_answer_got_lost_is_made_again_once_the_hub_restarted() {
    let app = App::launch(&TestStore::new(), PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    hub.faults(&["claim answer lost"]);
    assert_eq!(app.ready(hub.endpoint).await, Err("HUB_UNREACHABLE"));
    hub.faults(&[]);
    // The running hub accepted that claim, so its window is closed.
    assert_eq!(app.ready(hub.endpoint).await, Err("PAIR_WINDOW_CLOSED"));
    assert!(app.is_unpaired());
    hub.restart(&app.secret);
    app.ready(hub.endpoint).await.unwrap();
    assert_eq!(hub.seen().devices, [app.device().0]);
}

#[tokio::test]
async fn an_accepted_claim_that_never_got_revealed_waits_for_the_next_launch() {
    let records = TestStore::new();
    let app = App::launch(&records, PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    hub.faults(&["reveal lost"]);
    assert_eq!(app.ready(hub.endpoint).await, Err("HUB_UNREACHABLE"));
    hub.faults(&[]);
    for _ in 0..2 {
        // Even with an open window: this launch's one pairing code is used up.
        hub.restart(&app.secret);
        assert_eq!(
            app.ready(hub.endpoint).await,
            Err("HUB_PAIRING_NEEDS_RESTART")
        );
        assert!(app.is_unpaired());
    }
    assert_eq!(hub.seen().claims, 1);

    let next = App::launch(&records, PROFILE).await;
    hub.restart(&next.secret);
    next.ready(hub.endpoint).await.unwrap();
    assert_eq!(hub.seen().devices, [next.device().0]);
}

#[tokio::test]
async fn a_device_that_the_hub_already_knows_is_taken_over_instead_of_a_second_one() {
    let records = TestStore::new();
    let app = App::launch(&records, PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    hub.faults(&["reveal answer lost", "status down"]);
    assert_eq!(app.ready(hub.endpoint).await, Err("HUB_UNREACHABLE"));
    let next = App::launch(&records, PROFILE).await;
    hub.restart(&next.secret);
    // Without knowing what the hub has, there is no other claim.
    for _ in 0..2 {
        assert_eq!(next.ready(hub.endpoint).await, Err("UNAVAILABLE"));
        assert!(next.is_unpaired());
    }
    hub.faults(&[]);
    next.ready(hub.endpoint).await.unwrap();
    let seen = hub.seen();
    assert_eq!((seen.claims, seen.reveals), (1, 1));
    assert_eq!(seen.devices, [next.device().0]);

    // With its hub still there, the same launch finds out by itself.
    let app = App::launch(&TestStore::new(), PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    hub.faults(&["reveal answer lost"]);
    app.ready(hub.endpoint).await.unwrap();
    let seen = hub.seen();
    assert_eq!((seen.claims, seen.devices), (1, vec![app.device().0]));
}

#[tokio::test]
async fn an_app_that_ends_after_the_reveal_finds_its_device_at_the_next_launch() {
    let records = TestStore::new();
    let app = App::launch(&records, PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    hub.faults(&["reveal answer held"]);
    let pairing = tokio::spawn((app.on_ready)(hub.endpoint, app.client.clone()));
    hub.knows_a_device().await;
    pairing.abort();
    assert!(pairing.await.unwrap_err().is_cancelled());
    drop(app);

    let app = App::launch(&records, PROFILE).await;
    assert!(app.is_unpaired());
    hub.restart(&app.secret);
    app.ready(hub.endpoint).await.unwrap();
    let seen = hub.seen();
    assert_eq!((seen.claims, seen.devices), (1, vec![app.device().0]));
}

#[tokio::test]
async fn a_failed_store_never_costs_the_device() {
    let records = TestStore::new();
    records.fail_reads(true).unwrap();
    let app = App::launch(&records, PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    assert_eq!(app.ready(hub.endpoint).await, Err("STORE_UNAVAILABLE"));
    records.fail_reads(false).unwrap();
    records.replace_record(PROFILE, b"synthetic").unwrap();
    assert_eq!(app.ready(hub.endpoint).await, Err("STORE_CORRUPT"));
    assert_eq!(stored(&records), b"synthetic");
    records.remove_record(PROFILE).unwrap();
    records.fail_writes(true).unwrap();
    assert_eq!(app.ready(hub.endpoint).await, Err("STORE_WRITE_FAILED"));
    assert_eq!(hub.seen(), Seen::default());

    records.fail_writes(false).unwrap();
    hub.faults(&["reveal answer held"]);
    let pairing = tokio::spawn((app.on_ready)(hub.endpoint, app.client.clone()));
    hub.knows_a_device().await;
    records.fail_writes(true).unwrap();
    hub.tell(json!({ "do": "answer" }));
    assert_eq!(pairing.await.unwrap(), Err("STORE_WRITE_FAILED"));
    records.fail_writes(false).unwrap();
    app.ready(hub.endpoint).await.unwrap();
    let seen = hub.seen();
    assert_eq!((seen.claims, seen.devices), (1, vec![app.device().0]));
}

#[tokio::test]
async fn a_hub_with_an_owner_runs_on_without_this_computer() {
    let records = TestStore::new();
    let mut hub = Hub::start(&LaunchSecret::random().unwrap());
    hub.tell(json!({ "do": "own" }));
    for _ in 0..2 {
        let app = App::launch(&records, PROFILE).await;
        for _ in 0..2 {
            hub.restart(&app.secret);
            assert_eq!(app.ready(hub.endpoint).await, Ok(()));
            assert!(app.is_unpaired());
        }
        let refused = app.client.status().await.unwrap_err();
        assert_eq!(refused.code(), "HUB_NOT_PAIRED");
    }
    let seen = hub.seen();
    assert_eq!((seen.claims, seen.reveals), (4, 0));
    assert!(seen.devices.is_empty());
}

#[tokio::test]
async fn a_window_that_ran_out_opens_again_at_the_next_start() {
    let app = App::launch(&TestStore::new(), PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    hub.close_window();
    let (trust, mut claims) = (app.client.trust(), Claims::default());
    let since = SystemTime::now() - Duration::from_secs(300);
    let late = pair(trust, &app.secret, &mut claims, hub.endpoint, since).await;
    assert_eq!(late, Err("PAIR_WINDOW_CLOSED"));
    assert!(app.is_unpaired());
    hub.restart(&app.secret);
    app.ready(hub.endpoint).await.unwrap();
    assert_eq!(hub.seen().devices, [app.device().0]);
}

#[tokio::test]
async fn two_starts_at_once_make_one_device() {
    let app = App::launch(&TestStore::new(), PROFILE).await;
    let mut hub = Hub::start(&app.secret);
    let (left, right) = tokio::join!(app.ready(hub.endpoint), app.ready(hub.endpoint));
    assert_eq!((left, right), (Ok(()), Ok(())));
    let seen = hub.seen();
    assert_eq!((seen.claims, seen.devices), (1, vec![app.device().0]));
}

#[tokio::test]
async fn two_profiles_have_their_own_hub_and_device() {
    let records = TestStore::new();
    let left = App::launch(&records, PROFILE).await;
    let right = App::launch(&records, "dytest-other").await;
    assert!(left.secret.bytes() != right.secret.bytes());
    let mut left_hub = Hub::start(&left.secret);
    let mut right_hub = Hub::start(&right.secret);
    // The other profile's hub takes no claim made with this one's secret.
    left.ready(right_hub.endpoint).await.unwrap();
    assert!(left.is_unpaired() && right_hub.seen().devices.is_empty());
    left.ready(left_hub.endpoint).await.unwrap();
    right.ready(right_hub.endpoint).await.unwrap();
    assert!(left.device().1 != right.device().1);
    assert_eq!(left_hub.seen().devices, [left.device().0]);
    assert_eq!(right_hub.seen().devices, [right.device().0]);
    assert_eq!(
        left.ready(right_hub.endpoint).await,
        Err("HUB_IDENTITY_MISMATCH")
    );
}

#[tokio::test]
async fn an_unfinished_pairing_belongs_to_its_own_hub_until_it_completes() {
    let records = TestStore::new();
    let trust = opened(&records, PROFILE).await;
    assert!(trust.unfinished_pairing([1; 32]).await.unwrap().is_none());
    let made = trust.begin_pairing([1; 32]).await.unwrap();
    let found = trust.unfinished_pairing([1; 32]).await.unwrap().unwrap();
    assert!(found.transport_spki_hash() == made.transport_spki_hash());
    assert!(trust.unfinished_pairing([2; 32]).await.unwrap().is_none());
    let pairing = HubPairing::new(DEVICE, 3, &[]).unwrap();
    trust.complete_pairing(found, pairing).await.unwrap();
    let refused = trust.unfinished_pairing([1; 32]).await;
    assert_eq!(refused.unwrap_err(), TrustError::AlreadyPaired);
}

#[cfg(all(feature = "desktop", feature = "desktop-tests"))]
#[test]
fn an_app_without_its_profile_leaves_the_credential_store_alone() {
    use crate::{profile::ProfileChoice, sidecar::StartMaterial};

    let app = tauri::test::mock_app();
    let recovery = Box::new(|_: bool| -> Result<_, _> {
        unreachable!("no recovery code without a data folder")
    });
    let (mut material, _) = for_app(app.handle(), &ProfileChoice::Default, recovery).unwrap();
    assert!(material.start_frame().is_err());
    let last = material.last_refusal();
    assert_eq!(last.code(), Some("SIDECAR_PROFILE_UNAVAILABLE"));
}

#[test]
fn a_failed_pairing_says_nothing_but_a_fixed_code() {
    for error in [
        PairingError::InvalidInput,
        PairingError::InvalidKey,
        PairingError::ConnectionFailed,
        PairingError::TimedOut,
        PairingError::InvalidResponse,
    ] {
        let code = pairing_code(error);
        assert!(code.bytes().all(|byte| matches!(byte, b'A'..=b'Z' | b'_')));
    }
}
