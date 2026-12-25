//! Real device keys against a hub that is played in memory. It keeps the hub's own rules: an
//! operation belongs to one device, lives two minutes and counts once.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use draftyak_protocol::{
    device_api::{check_route_request_bytes, check_route_response_bytes},
    hash::jcs_sha256,
    jcs,
    sign::{self, base64url_decode, base64url_encode},
    statements::pair_confirm::DeviceCapability,
};
use draftyak_transport::{
    device_request::DeviceStatus,
    key_store::testing::TestStore,
    statements::{PreparedStatement, SignedStatement},
};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::{Answer, Approver, Failure, Halt, Names, confirm, explain, propose};
use crate::{
    approval::operation::{
        Asked, Kind, Operation,
        tests::{CANDIDATE, OWNER, asked, named, subject},
    },
    transport_adapter::{
        HubClient,
        tests::{
            DEVICE, PROFILE,
            hub::{Hub, HubKey},
            opened, paired,
        },
    },
    trust::HubTrust,
};

pub(crate) const PIN: &str = "482913";
/// 13:00:00 in New York on the hub's clock and on this computer's.
pub(crate) const START: u64 = 1_792_342_800_000;
const LIFE: u64 = 120_000;
/// Wrong PINs until the hub takes none at all.
const TRIES: u32 = 5;

type Edit = Box<dyn FnMut(&'static str, &mut Value) + Send>;

/// The kinds that take a secret before their challenge.
const SECRET_KINDS: [&str; 2] = ["tool.secret-set", "security.pin-change"];

struct Stored {
    device: String,
    review: Value,
    used: bool,
    secret: Option<String>,
}

pub(crate) struct State {
    /// Milliseconds since the start, on the hub's clock and on this computer's.
    pub(crate) now: u64,
    pub(crate) epoch: u64,
    pub(crate) confirmed: bool,
    pub(crate) capabilities: Vec<&'static str>,
    /// What the hub records for the next operation instead of the usual subject.
    pub(crate) subject: Option<Value>,
    /// The devices that wait for a comparison. Without a list every asked one does.
    pub(crate) waiting: Option<Vec<Value>>,
    /// Changes an answer on its way.
    pub(crate) edit: Option<Edit>,
    /// Loses the answer of a route, after the hub acted or before.
    pub(crate) lost: Option<(&'static str, bool)>,
    /// Holds the answer of a route back until the test lets it go.
    pub(crate) late: Option<(&'static str, oneshot::Receiver<()>)>,
    /// Refuses a route with a code.
    pub(crate) refused: Option<(&'static str, &'static str)>,
    /// The routes that were asked, in order.
    pub(crate) routes: Vec<&'static str>,
    /// The secrets that arrived, whatever the hub did with them.
    pub(crate) secrets: Vec<String>,
    /// The statements that the hub acted on.
    pub(crate) effects: Vec<Value>,
    pub(crate) made: u32,
    pin: String,
    wrong: u32,
    operations: BTreeMap<String, Stored>,
    challenges: BTreeMap<String, String>,
}

/// The hub of one paired device. Clones are the same hub.
#[derive(Clone)]
pub(crate) struct FakeHub {
    trust: HubTrust,
    state: Arc<Mutex<State>>,
}

impl FakeHub {
    pub(crate) async fn new() -> Self {
        let (records, key) = (TestStore::new(), HubKey::new());
        let trust = opened(&records, PROFILE).await;
        let attempted = trust.begin_pairing(key.pin()).await.unwrap();
        let pairing = draftyak_transport::key_store::HubPairing::new(DEVICE, 3, &[]).unwrap();
        trust.complete_pairing(attempted, pairing).await.unwrap();
        Self {
            trust,
            state: Arc::new(Mutex::new(State {
                now: 0,
                epoch: 3,
                confirmed: true,
                capabilities: vec!["read", "draft", "organize", "approve", "admin"],
                subject: None,
                waiting: None,
                edit: None,
                lost: None,
                late: None,
                refused: None,
                routes: Vec::new(),
                secrets: Vec::new(),
                effects: Vec::new(),
                made: 0,
                pin: PIN.to_owned(),
                wrong: 0,
                operations: BTreeMap::new(),
                challenges: BTreeMap::new(),
            })),
        }
    }

    pub(crate) fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn pass(&self, time: Duration) {
        self.state().now += u64::try_from(time.as_millis()).unwrap();
    }

    /// Forgets every pending operation and challenge, as a restart does.
    pub(crate) fn restart(&self) {
        let mut state = self.state();
        state.operations.clear();
        state.challenges.clear();
    }

    /// Checks a PIN as the hub does: some wrong ones, and then none is taken any more.
    pub(crate) fn check_pin(&self, pin: &Value) -> Result<(), &'static str> {
        let mut state = self.state();
        if state.wrong >= TRIES {
            return Err("PIN_LOCKED");
        }
        if pin.as_str() == Some(state.pin.as_str()) {
            state.wrong = 0;
            return Ok(());
        }
        state.wrong += 1;
        Err(if state.wrong >= TRIES {
            "PIN_LOCKED"
        } else {
            "PIN_INVALID"
        })
    }

    /// Every pending operation belongs to another device from now on.
    fn give_away(&self) {
        for stored in self.state().operations.values_mut() {
            stored.device = OWNER.to_owned();
        }
    }

    pub(crate) fn may(&self, capability: &str) -> Result<(), &'static str> {
        let state = self.state();
        if state.confirmed && state.capabilities.contains(&capability) {
            Ok(())
        } else {
            Err("FORBIDDEN")
        }
    }

    fn answer(
        &self,
        route: &'static str,
        id: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<Value, &'static str> {
        let body = body.map_or(Value::Null, |body| jcs::parse_strict(body).unwrap());
        let needed = |kind: &str| {
            if kind.starts_with("pair-confirm") {
                "approve"
            } else {
                "admin"
            }
        };
        match route {
            "new-operation" => {
                let kind = body["kind"].as_str().unwrap();
                self.may(needed(kind))?;
                let mut state = self.state();
                state.made += 1;
                let id = format!("01JAZ3W3B6Q8M2V0G5T9K4X{:03}", state.made);
                let subject = match (&state.subject, &state.waiting) {
                    (Some(subject), _) => subject.clone(),
                    (None, Some(waiting)) if kind == "pair-confirm" => waiting
                        .iter()
                        .find(|subject| subject["candidate"] == body["ids"][0])
                        .cloned()
                        .ok_or("NOT_FOUND")?,
                    _ => {
                        let mut subject = subject(Kind::find(kind).unwrap());
                        for member in ["address", "addresses", "capabilities", "recipient"] {
                            if let Some(value) = body.get(member) {
                                subject[member] = value.clone();
                            }
                        }
                        subject
                    }
                };
                let review = json!({
                    "id": id, "kind": kind, "digest": jcs_sha256(&subject).unwrap(),
                    "subject": subject, "expiresAt": START + state.now + LIFE,
                });
                let device = DEVICE.to_owned();
                state.operations.insert(
                    id.clone(),
                    Stored {
                        device,
                        review,
                        used: false,
                        secret: None,
                    },
                );
                Ok(json!({ "id": id }))
            }
            "operation-review" => {
                let review = self.standing(id.unwrap())?;
                self.may(needed(review["kind"].as_str().unwrap()))?;
                Ok(review)
            }
            "operation-secret" => {
                let (id, secret) = (id.unwrap(), body["secret"].as_str().unwrap());
                self.state().secrets.push(secret.to_owned());
                let review = self.standing(id)?;
                self.may("admin")?;
                let mut state = self.state();
                let stored = state.operations.get_mut(id).unwrap();
                if !SECRET_KINDS.contains(&review["kind"].as_str().unwrap()) {
                    return Err("NOT_FOUND");
                }
                if stored.secret.is_some() {
                    return Err("STALE");
                }
                let digits = secret.bytes().all(|byte| byte.is_ascii_digit());
                if review["kind"] == "security.pin-change"
                    && !(digits && (6..=64).contains(&secret.len()))
                {
                    return Err("INVALID_REQUEST");
                }
                stored.secret = Some(secret.to_owned());
                Ok(json!({ "id": id }))
            }
            "challenge" => {
                let id = body["id"].as_str().unwrap();
                let review = self.standing(id)?;
                self.may(needed(review["kind"].as_str().unwrap()))?;
                let empty = self.state().operations[id].secret.is_none();
                if empty && SECRET_KINDS.contains(&review["kind"].as_str().unwrap()) {
                    return Err("STALE");
                }
                let statement = self.statement(&review);
                let nonce = statement["nonce"].as_str().unwrap().to_owned();
                self.state().challenges.insert(nonce, id.to_owned());
                Ok(json!({
                    "kind": body["kind"], "id": id,
                    "statement": encoded(&statement),
                }))
            }
            "admin" | "pair-confirmation" => self.accept(&body),
            route => panic!("{route} isn't played here"),
        }
    }

    /// The record of an operation of this device that is neither over nor used.
    fn standing(&self, id: &str) -> Result<Value, &'static str> {
        let state = self.state();
        let stored = state.operations.get(id).ok_or("NOT_FOUND")?;
        if stored.device != DEVICE {
            return Err("NOT_FOUND");
        }
        let ends = stored.review["expiresAt"].as_u64().unwrap();
        let left = ends.checked_sub(START + state.now);
        match left {
            Some(left) if !stored.used => {
                let mut review = stored.review.clone();
                review["remainingMs"] = json!(left);
                Ok(review)
            }
            _ => Err("STALE"),
        }
    }

    fn statement(&self, review: &Value) -> Value {
        let names = self.names().unwrap();
        let mut state = self.state();
        state.made += 1;
        let mut nonce = [0; 16];
        nonce[..4].copy_from_slice(&state.made.to_be_bytes());
        let issued = START + state.now;
        let mut statement = json!({
            "v": 1, "hub": names.hub, "epoch": state.epoch, "device": names.device,
            "nonce": base64url_encode(&nonce), "iat": issued, "exp": issued + LIFE,
        });
        let subject = &review["subject"];
        let more = if review["kind"] == "pair-confirm" {
            json!({
                "candidate": subject["candidate"], "role": "device",
                "transportSpkiSha256": subject["transportSpkiSha256"],
                "signingKey": subject["signingKey"], "capabilities": subject["capabilities"],
            })
        } else {
            json!({"op": review["id"], "kind": review["kind"], "digest": review["digest"]})
        };
        let members = statement.as_object_mut().unwrap();
        members.extend(more.as_object().unwrap().clone());
        statement
    }

    fn accept(&self, envelope: &Value) -> Result<Value, &'static str> {
        let decode = |member: &str| base64url_decode(envelope[member].as_str().unwrap()).unwrap();
        let bytes = decode("statement");
        let statement = jcs::parse_strict(&bytes).unwrap();
        let typ = if statement["op"].is_string() {
            "admin.v1"
        } else {
            "pair-confirm.v1"
        };
        let key = self
            .trust
            .admit()
            .unwrap()
            .hub()
            .identity()
            .signing_public_key();
        let signed = sign::verify(typ, &bytes, &decode("signature"), &key);
        if signed.unwrap().is_none() {
            return Err("SIGNATURE_INVALID");
        }
        self.may(if typ == "admin.v1" {
            "admin"
        } else {
            "approve"
        })?;
        let nonce = statement["nonce"].as_str().unwrap();
        let id = self
            .state()
            .challenges
            .get(nonce)
            .cloned()
            .ok_or("CHALLENGE_INVALID")?;
        self.standing(&id)?;
        self.check_pin(&envelope["pin"])?;
        let mut state = self.state();
        state.challenges.remove(nonce);
        let stored = state.operations.get_mut(&id).unwrap();
        stored.used = true;
        let secret = stored.secret.take();
        if statement["kind"] == "security.pin-change" {
            state.pin = secret.unwrap();
        }
        state.effects.push(statement);
        Ok(json!({"kind": typ, "id": id}))
    }
}

pub(crate) fn encoded(statement: &Value) -> String {
    base64url_encode(jcs::canonicalize(statement).unwrap().as_bytes())
}

impl Approver for FakeHub {
    fn names(&self) -> Result<Names, Failure> {
        HubClient::new(self.trust.clone()).names()
    }

    fn device_status(&self) -> Answer<'_, DeviceStatus> {
        let mut state = self.state();
        state.routes.push("status");
        let capabilities: Vec<DeviceCapability> =
            serde_json::from_value(json!(state.capabilities)).unwrap();
        let status = DeviceStatus {
            device_id: DEVICE.to_owned(),
            epoch: state.epoch,
            confirmed: state.confirmed,
            capabilities,
            test_upstreams: false,
        };
        Box::pin(async move { Ok(status) })
    }

    /// Keeps the rules of the real connection: contract-checked both ways, and the answer to an ID
    /// is about that ID.
    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>> {
        Box::pin(async move {
            assert!(check_route_request_bytes(route, body), "{route}");
            self.state().routes.push(route);
            tokio::task::yield_now().await;
            let late = self.state().late.take_if(|(at, _)| *at == route);
            if let Some((_, go)) = late {
                let _ = go.await;
            }
            let lost = Failure {
                code: "HUB_UNANSWERED",
                may_have_applied: true,
            };
            let losing = self.state().lost.take_if(|(at, _)| *at == route);
            if matches!(losing, Some((_, false))) {
                return Err(lost);
            }
            let refusal = self.state().refused.filter(|(at, _)| *at == route);
            let mut answer = match refusal {
                Some((_, code)) => Err(code),
                None => self.answer(route, id, body),
            }
            .map_err(|code| Failure {
                code,
                may_have_applied: code == "UNAVAILABLE",
            })?;
            if losing.is_some() {
                return Err(lost);
            }
            let edit = self.state().edit.take();
            if let Some(mut edit) = edit {
                edit(route, &mut answer);
                self.state().edit = Some(edit);
            }
            let bytes = answer.to_string().into_bytes();
            if !check_route_response_bytes(route, &bytes) || id.is_some_and(|id| answer["id"] != id)
            {
                return Err(Failure {
                    code: "HUB_ANSWER_INVALID",
                    may_have_applied: true,
                });
            }
            Ok(Zeroizing::new(bytes))
        })
    }

    fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, Failure> {
        Ok(self.trust.sign(statement)?)
    }
}

fn confirmable() -> impl Iterator<Item = Kind> {
    Kind::ALL
        .into_iter()
        .filter(|kind| kind.confirmable() && !kind.takes_secret())
}

fn count(hub: &FakeHub, route: &str) -> usize {
    hub.state().routes.iter().filter(|at| **at == route).count()
}

/// A hub and an operation that the owner has just read.
async fn read(kind: Kind) -> (FakeHub, Asked, Operation) {
    let hub = FakeHub::new().await;
    let asked = asked(kind);
    let shown = propose(&hub, &asked).await.unwrap();
    (hub, asked, shown)
}

/// Changes one member of the record that the hub answers with, and its digest with it.
fn rewrite(member: &'static str, value: Value) -> Edit {
    Box::new(move |route, answer| {
        if route == "operation-review" {
            answer["subject"][member] = value.clone();
            answer["digest"] = json!(jcs_sha256(&answer["subject"]).unwrap());
        }
    })
}

#[tokio::test]
async fn each_kind_is_signed_once_for_exactly_what_was_shown() {
    for kind in confirmable() {
        let (hub, asked, shown) = read(kind).await;
        confirm(&hub, &asked, &shown, PIN).await.unwrap();
        let state = hub.state();
        assert_eq!(
            state.routes,
            [
                "status",
                "new-operation",
                "operation-review",
                "operation-review",
                "challenge",
                kind.route()
            ],
            "{kind:?}"
        );
        let [statement] = &state.effects[..] else {
            panic!("{kind:?} had another number of effects");
        };
        if kind == Kind::PairConfirm {
            assert_eq!(statement["candidate"], CANDIDATE);
        } else {
            assert_eq!(statement["op"], shown.id());
            assert_eq!(statement["digest"], shown.review()["digest"]);
        }
    }
}

#[tokio::test]
async fn a_plugin_is_never_signed_while_its_hosts_can_not_be_shown() {
    for kind in [Kind::PluginInstall, Kind::PluginUpgrade] {
        let (hub, asked, shown) = read(kind).await;
        assert_eq!(
            confirm(&hub, &asked, &shown, PIN).await,
            Err(Halt::Over("OPERATION_KIND_REFUSED"))
        );
        assert_eq!(count(&hub, "challenge"), 0);
    }
}

#[tokio::test]
async fn a_record_that_changes_after_it_was_read_is_never_confirmed() {
    let changes: [(Kind, &'static str, Value); 14] = [
        (Kind::PairConfirm, "name", json!("Other device")),
        (Kind::PairConfirm, "sas", json!("004918")),
        (Kind::PairConfirm, "candidate", json!(OWNER)),
        (
            Kind::PairConfirm,
            "transportSpkiSha256",
            json!("c".repeat(64)),
        ),
        (Kind::AccountConnect, "address", json!("other@example.test")),
        (Kind::AccountModeFull, "alias", json!("gmail-2")),
        (
            Kind::RoutingLoosen,
            "endpoint",
            json!("https://other.example.test/v1"),
        ),
        (Kind::RoutingLoosen, "providerName", json!("Other provider")),
        (Kind::AutoDraftEnable, "profile", json!("messages-api-v1")),
        (Kind::AutoDraftEnable, "instance", json!(OWNER)),
        (Kind::BindAddressAdd, "current", json!(["10.0.0.2:7443"])),
        (Kind::AdvertisedAddressesSet, "current", json!([])),
        (Kind::DeviceCapabilities, "name", json!("Other device")),
        (Kind::DataExport, "address", json!("other@example.test")),
    ];
    for (kind, member, value) in changes {
        let (hub, asked, shown) = read(kind).await;
        hub.state().edit = Some(rewrite(member, value));
        let halt = confirm(&hub, &asked, &shown, PIN).await.unwrap_err();
        assert!(matches!(halt, Halt::Over(_)), "{kind:?} {member}: {halt:?}");
        assert_eq!(count(&hub, "challenge") + count(&hub, kind.route()), 0);
    }

    let (hub, asked, shown) = read(Kind::DataBackup).await;
    hub.state().edit = Some(Box::new(|route, answer| {
        if route == "operation-review" {
            answer["expiresAt"] = json!(answer["expiresAt"].as_u64().unwrap() + 1);
        }
    }));
    assert_eq!(
        confirm(&hub, &asked, &shown, PIN).await,
        Err(Halt::Over("OPERATION_CHANGED"))
    );
    assert_eq!(hub.state().effects.len(), 0);
}

#[tokio::test]
async fn a_record_with_another_digest_kind_or_id_is_never_shown() {
    let edits: [(&'static str, Edit); 4] = [
        (
            "digest",
            Box::new(|route, answer| {
                if route == "operation-review" {
                    answer["digest"] = json!("0".repeat(64));
                }
            }),
        ),
        (
            "subject",
            Box::new(|route, answer| {
                if route == "operation-review" {
                    answer["subject"]["alias"] = json!("gmail-2");
                }
            }),
        ),
        (
            "kind",
            Box::new(|route, answer| {
                if route == "operation-review" {
                    answer["kind"] = json!("account.mode-full");
                }
            }),
        ),
        ("account", rewrite("account", json!(OWNER))),
    ];
    for (name, edit) in edits {
        let hub = FakeHub::new().await;
        hub.state().edit = Some(edit);
        let failure = propose(&hub, &asked(Kind::AccountDisconnect))
            .await
            .unwrap_err();
        assert!(
            ["HUB_ANSWER_INVALID", "OPERATION_MISMATCH"].contains(&failure.code),
            "{name}: {failure:?}"
        );
    }
}

/// One change to the challenge on its way from the hub.
fn forge(change: impl Fn(&mut Value, &mut Value) + Send + 'static) -> Edit {
    Box::new(move |route, answer| {
        if route == "challenge" {
            let bytes = base64url_decode(answer["statement"].as_str().unwrap()).unwrap();
            let mut statement = jcs::parse_strict(&bytes).unwrap();
            change(answer, &mut statement);
            answer["statement"] = json!(encoded(&statement));
        }
    })
}

#[tokio::test]
async fn no_other_statement_is_signed_in_place_of_the_shown_one() {
    let start = START;
    let shared: Vec<(&str, Value)> = vec![
        ("hub", json!("f".repeat(64))),
        ("device", json!(OWNER)),
        ("epoch", json!(4)),
        ("epoch", json!(2)),
        ("nonce", json!("short")),
        ("v", json!(2)),
        ("iat", json!(start - LIFE - 1)),
        ("iat", json!(start + LIFE + 1)),
        ("exp", json!(start + LIFE + 1)),
        ("extra", json!(1)),
    ];
    let mut admin = shared.clone();
    admin.extend([
        ("op", json!(OWNER)),
        ("kind", json!("account.mode-full")),
        ("kind", json!("policy.routing-loosen")),
        ("digest", json!("0".repeat(64))),
    ]);
    let mut pair = shared;
    pair.extend([
        ("candidate", json!(OWNER)),
        ("transportSpkiSha256", json!("c".repeat(64))),
        ("capabilities", json!(["read"])),
        ("role", json!("owner")),
    ]);
    for (kind, changes) in [(Kind::AccountDisconnect, admin), (Kind::PairConfirm, pair)] {
        for (member, value) in changes {
            let (hub, asked, shown) = read(kind).await;
            let label = format!("{kind:?} {member} {value}");
            hub.state().edit = Some(forge(move |_, statement| statement[member] = value.clone()));
            let halt = confirm(&hub, &asked, &shown, PIN).await.unwrap_err();
            assert!(!matches!(halt, Halt::Unknown(_)), "{label}: {halt:?}");
            assert_eq!(count(&hub, kind.route()), 0, "{label} was sent");
        }
        for (member, value) in [("id", json!(OWNER)), ("kind", json!("approval.send.v1"))] {
            let (hub, asked, shown) = read(kind).await;
            hub.state().edit = Some(forge(move |answer, _| answer[member] = value.clone()));
            assert!(confirm(&hub, &asked, &shown, PIN).await.is_err());
            assert_eq!(count(&hub, kind.route()), 0, "{kind:?} {member} was sent");
        }
    }
}

#[tokio::test]
async fn a_challenge_from_before_or_after_the_operation_is_not_signed() {
    for (issued, taken) in [
        (START - 1, false),
        (START, true),
        (START + LIFE, true),
        (START + LIFE + 1, false),
    ] {
        let (hub, asked, shown) = read(Kind::DataBackup).await;
        hub.state().edit = Some(forge(move |_, statement| {
            statement["iat"] = json!(issued);
            statement["exp"] = json!(issued + LIFE);
        }));
        let result = confirm(&hub, &asked, &shown, PIN).await;
        if !taken {
            assert_eq!(result, Err(Halt::Over("CHALLENGE_MISMATCH")), "{issued}");
        }
        assert_eq!(count(&hub, "admin"), usize::from(taken), "{issued}");
    }
}

#[tokio::test]
async fn a_wrong_pin_leaves_the_operation_and_too_many_lock_it() {
    let (hub, asked, shown) = read(Kind::AccountDisconnect).await;
    for bad in [
        "",
        "12345",
        "48291a",
        "482913 ",
        "４８２９１３",
        &"1".repeat(65),
    ] {
        assert_eq!(
            confirm(&hub, &asked, &shown, bad).await,
            Err(Halt::Standing("PIN_FORMAT"))
        );
    }
    assert_eq!(count(&hub, "challenge"), 0, "nothing is asked with no PIN");

    assert_eq!(
        confirm(&hub, &asked, &shown, "000000").await,
        Err(Halt::Standing("PIN_INVALID"))
    );
    confirm(&hub, &asked, &shown, PIN).await.unwrap();

    let (hub, asked, shown) = read(Kind::AccountDisconnect).await;
    for _ in 1..TRIES {
        assert_eq!(
            confirm(&hub, &asked, &shown, "000000").await,
            Err(Halt::Standing("PIN_INVALID"))
        );
    }
    for pin in ["000000", PIN] {
        assert_eq!(
            confirm(&hub, &asked, &shown, pin).await,
            Err(Halt::Standing("PIN_LOCKED"))
        );
    }
    assert_eq!(hub.state().effects.len(), 0);
}

#[tokio::test]
async fn an_operation_that_is_over_used_or_another_devices_is_refused() {
    for (what, code) in [
        ("ended", "STALE"),
        ("restart", "NOT_FOUND"),
        ("other", "NOT_FOUND"),
    ] {
        let (hub, asked, shown) = read(Kind::AccountDisconnect).await;
        match what {
            "ended" => hub.pass(Duration::from_secs(121)),
            "restart" => hub.restart(),
            _ => hub.give_away(),
        }
        assert_eq!(
            confirm(&hub, &asked, &shown, PIN).await,
            Err(Halt::Over(code)),
            "{what}"
        );
        assert_eq!(count(&hub, "admin"), 0);
    }
    let (hub, asked, shown) = read(Kind::AccountDisconnect).await;
    confirm(&hub, &asked, &shown, PIN).await.unwrap();
    assert_eq!(
        confirm(&hub, &asked, &shown, PIN).await,
        Err(Halt::Over("STALE"))
    );
    assert_eq!(hub.state().effects.len(), 1);
}

#[tokio::test]
async fn a_request_that_the_hub_calls_stale_is_over_for_every_kind() {
    for kind in confirmable() {
        for (route, sent) in [("challenge", 0), (kind.route(), 1)] {
            let (hub, asked, shown) = read(kind).await;
            hub.state().refused = Some((route, "STALE"));
            assert_eq!(
                confirm(&hub, &asked, &shown, PIN).await,
                Err(Halt::Over("STALE")),
                "{kind:?} at {route}"
            );
            assert_eq!(count(&hub, kind.route()), sent, "{kind:?} at {route}");
            assert_eq!(hub.state().effects.len(), 0);
        }
    }
}

#[tokio::test]
async fn a_lost_answer_is_read_back_and_never_sent_again() {
    for (route, kind) in [
        ("admin", Kind::AccountDisconnect),
        ("pair-confirmation", Kind::PairConfirm),
    ] {
        let (hub, asked, shown) = read(kind).await;
        hub.state().lost = Some((route, true));
        assert_eq!(
            confirm(&hub, &asked, &shown, PIN).await,
            Err(Halt::Unknown("HUB_UNANSWERED"))
        );
        assert_eq!((count(&hub, route), hub.state().effects.len()), (1, 1));

        let (hub, asked, shown) = read(kind).await;
        hub.state().lost = Some((route, false));
        assert_eq!(
            confirm(&hub, &asked, &shown, PIN).await,
            Err(Halt::Standing("HUB_UNANSWERED"))
        );
        assert_eq!((count(&hub, route), hub.state().effects.len()), (1, 0));
        confirm(&hub, &asked, &shown, PIN).await.unwrap();
        assert_eq!(hub.state().effects.len(), 1);
    }
}

#[tokio::test]
async fn an_answer_about_another_operation_counts_as_unknown() {
    let (hub, asked, shown) = read(Kind::AccountDisconnect).await;
    hub.state().edit = Some(Box::new(|route, answer| {
        if route == "admin" {
            answer["id"] = json!(OWNER);
        }
    }));
    assert_eq!(
        confirm(&hub, &asked, &shown, PIN).await,
        Err(Halt::Unknown("HUB_ANSWER_INVALID"))
    );
}

#[tokio::test]
async fn a_device_without_the_right_or_revoked_meanwhile_confirms_nothing() {
    for (kind, missing) in [
        (Kind::PairConfirm, "admin"),
        (Kind::PairConfirm, "approve"),
        (Kind::AccountConnect, "admin"),
        (Kind::DeviceCapabilities, "draft"),
    ] {
        let hub = FakeHub::new().await;
        hub.state().capabilities.retain(|held| *held != missing);
        assert_eq!(
            propose(&hub, &asked(kind)).await.unwrap_err(),
            Failure::refused("DEVICE_CAPABILITY_MISSING"),
            "{kind:?} without {missing}"
        );
    }
    let hub = FakeHub::new().await;
    hub.state().confirmed = false;
    assert_eq!(
        propose(&hub, &asked(Kind::AccountConnect))
            .await
            .unwrap_err(),
        Failure::refused("DEVICE_NOT_CONFIRMED")
    );
    assert_eq!(hub.state().routes, ["status"]);

    let (hub, asked, shown) = read(Kind::PairConfirm).await;
    hub.state().capabilities.clear();
    assert_eq!(
        confirm(&hub, &asked, &shown, PIN).await,
        Err(Halt::Over("FORBIDDEN"))
    );
    assert_eq!(hub.state().effects.len(), 0);
}

#[tokio::test]
async fn nothing_is_asked_while_a_value_is_missing() {
    let hub = FakeHub::new().await;
    let failure = propose(&hub, &named(Kind::DeviceCapabilities)).await;
    assert_eq!(
        failure.unwrap_err(),
        Failure::refused("OPERATION_REQUEST_INVALID")
    );
    assert!(hub.state().routes.is_empty());
}

#[tokio::test]
async fn a_kind_that_the_hub_does_not_serve_stays_refused() {
    let hub = FakeHub::new().await;
    hub.state().refused = Some(("new-operation", "INVALID_REQUEST"));
    let failure = propose(&hub, &asked(Kind::DataBackup)).await.unwrap_err();
    assert_eq!(failure, Failure::refused("INVALID_REQUEST"));
    assert_eq!(explain(failure.code), "This hub can't do this yet.");
}

#[tokio::test]
async fn the_statement_is_for_the_epoch_that_the_device_knows() {
    let (hub, asked, shown) = read(Kind::AccountDisconnect).await;
    hub.state().epoch = 4;
    assert_eq!(
        confirm(&hub, &asked, &shown, PIN).await,
        Err(Halt::Over("STATEMENT_OTHER_EPOCH"))
    );
    assert_eq!(count(&hub, "admin"), 0);
}

/// The whole way over a pinned connection: what goes out is what the real contract takes.
#[tokio::test]
async fn an_operation_is_made_shown_and_confirmed_over_the_pinned_connection() {
    const OPERATION: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
    let (records, key) = (TestStore::new(), HubKey::new());
    let pin: String = key.pin().iter().map(|byte| format!("{byte:02x}")).collect();
    let kind = Kind::AccountConnect;
    let digest = jcs_sha256(&subject(kind)).unwrap();
    let text = |value: Value| json!({"text": value.to_string()});
    let review = json!({
        "id": OPERATION, "kind": kind.name(), "digest": digest, "subject": subject(kind),
        "expiresAt": START + LIFE, "remainingMs": LIFE,
    });
    let statement = json!({
        "v": 1, "hub": pin, "epoch": 3, "device": DEVICE, "nonce": "AAECAwQFBgcICQoLDA0ODw",
        "iat": START, "exp": START + LIFE, "op": OPERATION, "kind": kind.name(),
        "digest": digest,
    });
    let script = json!([
        text(json!({
            "deviceId": DEVICE, "epoch": 3, "confirmed": true, "testUpstreams": false,
            "capabilities": ["read", "draft", "organize", "approve", "admin"],
        })),
        text(json!({"id": OPERATION})),
        text(review.clone()),
        text(review),
        text(json!({
            "id": OPERATION, "kind": "admin.v1", "statement": encoded(&statement),
        })),
        text(json!({"id": OPERATION, "kind": "admin.v1"})),
    ]);
    let (peer, _): (Hub, _) = paired(&records, PROFILE, &key, script).await;
    let trust = opened(&records, PROFILE).await;
    let public = trust.admit().unwrap().hub().identity().signing_public_key();
    let client = HubClient::new(trust);

    let shown = propose(&client, &asked(kind)).await.unwrap();
    confirm(&client, &asked(kind), &shown, PIN).await.unwrap();

    let mut requests = (0..6).map(|_| peer.event("request"));
    let paths: Vec<String> = requests
        .by_ref()
        .take(5)
        .map(|request| request["path"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        paths,
        [
            "/device/v1/status".to_owned(),
            "/device/v1/operations".to_owned(),
            format!("/device/v1/operations/{OPERATION}"),
            format!("/device/v1/operations/{OPERATION}"),
            "/device/v1/challenges".to_owned(),
        ]
    );
    let last = requests.next().unwrap();
    assert_eq!(last["path"], "/device/v1/admin");
    let envelope = jcs::parse_strict(last["body"].as_str().unwrap().as_bytes()).unwrap();
    assert_eq!(envelope["pin"], PIN);
    assert_eq!(envelope["statement"], encoded(&statement));
    let signature = base64url_decode(envelope["signature"].as_str().unwrap()).unwrap();
    let bytes = jcs::canonicalize(&statement).unwrap();
    let verified = sign::verify("admin.v1", bytes.as_bytes(), &signature, &public);
    assert!(verified.unwrap().is_some());
    let seen = peer.stop();
    assert_eq!((seen.requests, seen.unexpected), (6, 0));
}
