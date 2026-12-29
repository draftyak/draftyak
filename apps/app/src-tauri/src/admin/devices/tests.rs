//! A hub in memory that also lists its devices and takes a device's access away by its own rules.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use draftyak_protocol::{
    device_api::{check_route_request_bytes, check_route_response_bytes},
    jcs,
};
use draftyak_transport::{
    device_request::DeviceStatus,
    key_store::testing::TestStore,
    statements::{PreparedStatement, SignedStatement},
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{Device, DeviceHub, PAGES, read};
use crate::{
    approval::{
        admin_confirm::{
            Answer, Approver, Failure, Names,
            tests::{FakeHub, START},
        },
        operation::{
            Kind,
            tests::{CANDIDATE, subject},
        },
    },
    transport_adapter::{
        HubClient,
        tests::{DEVICE, PROFILE, hub::HubKey, opened, paired},
    },
};

pub(crate) const EVERY_RIGHT: &[&str] = &["read", "draft", "organize", "approve", "admin"];
/// Listed after [`CANDIDATE`], and never confirmed.
pub(crate) const PENDING: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RT";

type Edit = Box<dyn FnMut(&mut Value) + Send>;

pub(crate) struct Side {
    pub(crate) devices: Vec<Value>,
    pub(crate) recovering: bool,
    /// Messages that lose their approval with the next device.
    pub(crate) approved: u64,
    page: usize,
    /// Changes a page on its way.
    pub(crate) edit: Option<Edit>,
    /// Where each asked page started.
    pub(crate) pages: Vec<Option<String>>,
}

#[derive(Clone)]
pub(crate) struct Listed {
    pub(crate) hub: FakeHub,
    side: Arc<Mutex<Side>>,
}

/// A device as the hub lists it at epoch 3. Without rights it isn't confirmed.
pub(crate) fn device(id: &str, name: &str, capabilities: &[&str]) -> Value {
    let confirmed = (!capabilities.is_empty()).then_some(3);
    json!({
        "id": id, "name": name, "keyClass": confirmed.map(|_| "keyring"),
        "capabilities": capabilities, "confirmedEpoch": confirmed, "revoked": false,
        "pairedAt": START, "spkiSha256": "b".repeat(64),
        "approvalKey": subject(Kind::PairConfirm)["signingKey"],
    })
}

fn approves(device: &Value) -> bool {
    device["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("approve"))
}

impl Listed {
    /// This computer, a lost laptop with every right, and a device that nobody confirmed.
    pub(crate) async fn new() -> Self {
        Self {
            hub: FakeHub::new().await,
            side: Arc::new(Mutex::new(Side {
                devices: vec![
                    device(DEVICE, "This computer", EVERY_RIGHT),
                    device(CANDIDATE, "Test laptop", EVERY_RIGHT),
                    device(PENDING, "Someone's phone", &[]),
                ],
                recovering: false,
                approved: 0,
                page: 50,
                edit: None,
                pages: Vec::new(),
            })),
        }
    }

    pub(crate) fn side(&self) -> MutexGuard<'_, Side> {
        self.side.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the stored record of the device `id`.
    pub(crate) fn change(&self, id: &str, member: &str, value: Value) {
        let mut side = self.side();
        let stored = side.devices.iter_mut().find(|device| device["id"] == id);
        stored.unwrap()[member] = value;
    }

    pub(crate) fn asked(&self, route: &str) -> usize {
        let state = self.hub.state();
        state.routes.iter().filter(|at| **at == route).count()
    }

    fn refusal(&self, route: &str) -> Option<&'static str> {
        let refused = self.hub.state().refused.filter(|(at, _)| *at == route);
        refused.map(|(_, code)| code)
    }

    pub(crate) fn revoke(&self, id: &str) -> Result<Value, &'static str> {
        let mut side = self.side();
        let approvers = side
            .devices
            .iter()
            .filter(|device| approves(device))
            .count();
        let (recovering, approved) = (side.recovering, side.approved);
        let device = side
            .devices
            .iter_mut()
            .find(|device| device["id"] == id)
            .ok_or("NOT_FOUND")?;
        if approves(device) && approvers == 1 && !recovering {
            return Err("FORBIDDEN");
        }
        if device["revoked"] == true {
            return Ok(json!({"revoked": false, "reapproval": 0}));
        }
        device["revoked"] = json!(true);
        device["capabilities"] = json!([]);
        if id == DEVICE {
            self.hub.state().refused = Some(("status", "FORBIDDEN"));
        }
        Ok(json!({"revoked": true, "reapproval": approved}))
    }

    fn answer(&self, route: &str, body: Option<&[u8]>) -> Result<Value, &'static str> {
        if let Some(code) = self.refusal(route) {
            return Err(code);
        }
        if route == "recovery-status" {
            self.hub.may("read")?;
            let recovery = self.side().recovering.then(|| {
                json!({
                    "id": PENDING, "state": "waiting", "startedAt": START,
                    "remainingMs": 60_000, "lapsesAt": START + 1,
                })
            });
            return Ok(json!({ "recovery": recovery }));
        }
        let body = jcs::parse_strict(body.unwrap()).unwrap();
        self.hub.may("approve")?;
        self.hub.check_pin(&body["pin"])?;
        self.revoke(body["device"].as_str().unwrap())
    }
}

impl Approver for Listed {
    fn names(&self) -> Result<Names, Failure> {
        self.hub.names()
    }

    fn device_status(&self) -> Answer<'_, DeviceStatus> {
        match self.refusal("status") {
            Some(code) => Box::pin(async move { Err(Failure::refused(code)) }),
            None => self.hub.device_status(),
        }
    }

    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>> {
        if !["device-revocation", "recovery-status"].contains(&route) {
            return self.hub.ask(route, id, body);
        }
        Box::pin(async move {
            assert!(check_route_request_bytes(route, body), "{route}");
            let lost = {
                let mut state = self.hub.state();
                state.routes.push(route);
                state.lost.take_if(|(at, _)| *at == route)
            };
            const LOST: Failure = Failure {
                code: "HUB_UNANSWERED",
                may_have_applied: true,
            };
            if matches!(lost, Some((_, false))) {
                return Err(LOST);
            }
            let answer = self.answer(route, body).map_err(|code| Failure {
                code,
                may_have_applied: code == "UNAVAILABLE",
            })?;
            if lost.is_some() {
                return Err(LOST);
            }
            let bytes = answer.to_string().into_bytes();
            assert!(check_route_response_bytes(route, &bytes), "{route}");
            Ok(Zeroizing::new(bytes))
        })
    }

    fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, Failure> {
        self.hub.sign(statement)
    }
}

impl DeviceHub for Listed {
    fn device_page<'a>(&'a self, after: Option<&'a str>) -> Answer<'a, Vec<u8>> {
        Box::pin(async move {
            self.hub.may("admin").map_err(Failure::refused)?;
            if let Some(code) = self.refusal("pageDevices") {
                return Err(Failure::refused(code));
            }
            let epoch = self.hub.state().epoch;
            let mut side = self.side();
            side.pages.push(after.map(str::to_owned));
            let mut rest = side
                .devices
                .iter()
                .filter(|device| after.is_none_or(|after| device["id"].as_str().unwrap() > after));
            let devices: Vec<Value> = rest.by_ref().take(side.page).cloned().collect();
            let next = rest
                .next()
                .and(devices.last())
                .map(|last| last["id"].clone());
            let mut page = json!({"epoch": epoch, "devices": devices, "nextId": next});
            if let Some(edit) = &mut side.edit {
                edit(&mut page);
            }
            Ok(page.to_string().into_bytes())
        })
    }
}

/// Test IDs in the order of their numbers.
fn numbered(number: usize) -> Value {
    let id = format!("01JAZ3W3B6Q8M2V0G5T9K4{number:04}");
    device(&id, "Test device", &["read"])
}

fn ids(devices: &[Device]) -> Vec<&str> {
    devices.iter().map(|device| device.id.as_str()).collect()
}

#[tokio::test]
async fn every_page_is_read_once_and_in_order() {
    let hub = Listed::new().await;
    let all: Vec<Value> = (0..120).map(numbered).collect();
    hub.side().devices = all.clone();
    let devices = read(&hub, 3).await.unwrap();
    let wanted: Vec<&str> = all
        .iter()
        .map(|device| device["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids(&devices), wanted);
    let starts = [None, Some(wanted[49]), Some(wanted[99])];
    assert_eq!(
        hub.side().pages,
        starts.map(|start| start.map(str::to_owned))
    );

    hub.side().devices.clear();
    assert!(read(&hub, 3).await.unwrap().is_empty());
}

#[tokio::test]
async fn the_list_comes_page_by_page_over_the_pinned_connection() {
    let (records, key) = (TestStore::new(), HubKey::new());
    let all = [numbered(0), numbered(1)];
    let page = |device: &Value, next: Option<&Value>| {
        let page = json!({"epoch": 3, "devices": [device], "nextId": next});
        json!({ "text": page.to_string() })
    };
    let script = json!([
        page(&all[0], Some(&all[0]["id"])),
        page(&all[1], None),
        {"status": 404, "text": r#"{"code":"NOT_FOUND"}"#},
    ]);
    let (peer, _) = paired(&records, PROFILE, &key, script).await;
    let client = HubClient::new(opened(&records, PROFILE).await);
    let devices = read(&client, 3).await.unwrap();
    let wanted = all.each_ref().map(|device| device["id"].as_str().unwrap());
    assert_eq!(ids(&devices), wanted);
    let refused = read(&client, 3).await.map(|_| ()).unwrap_err();
    assert_eq!(refused, Failure::refused("NOT_FOUND"));

    let further = format!("/api/v1/devices?afterId={}", wanted[0]);
    for path in ["/api/v1/devices", &further, "/api/v1/devices"] {
        let request = peer.event("request");
        assert_eq!(
            (&request["method"], &request["path"]),
            (&json!("GET"), &json!(path))
        );
    }
    let seen = peer.stop();
    assert_eq!((seen.requests, seen.unexpected), (3, 0));
}

#[tokio::test]
async fn a_device_without_access_is_listed_whatever_the_reason() {
    let hub = Listed::new().await;
    let mut test_keys = device(CANDIDATE, "Test keys", EVERY_RIGHT);
    test_keys["keyClass"] = json!("dev");
    test_keys["capabilities"] = json!([]);
    let mut restored = device(PENDING, "\u{1f4bb}".repeat(64).as_str(), EVERY_RIGHT);
    restored["confirmedEpoch"] = json!(2);
    restored["capabilities"] = json!([]);
    hub.side().devices = vec![test_keys, restored];
    let devices = read(&hub, 3).await.unwrap();
    assert_eq!(ids(&devices), [CANDIDATE, PENDING]);
    assert!(devices.iter().all(|device| device.capabilities.is_empty()));
}

#[tokio::test]
async fn a_page_that_breaks_the_hubs_own_rules_is_not_used() {
    let edits: Vec<(&str, Edit)> = vec![
        ("a missing member", {
            Box::new(|page| {
                page.as_object_mut().unwrap().remove("nextId");
            })
        }),
        ("another member", Box::new(|page| page["total"] = json!(3))),
        ("another epoch", Box::new(|page| page["epoch"] = json!(4))),
        ("no list", Box::new(|page| page["devices"] = Value::Null)),
        ("the end of another page", {
            Box::new(|page| page["nextId"] = json!(DEVICE))
        }),
        ("a next page after nothing", {
            Box::new(|page| {
                page["devices"] = json!([]);
                page["nextId"] = json!(DEVICE);
            })
        }),
        ("a repeated device", {
            Box::new(|page| page["devices"][2] = page["devices"][1].clone())
        }),
        ("another order", {
            Box::new(|page| page["devices"].as_array_mut().unwrap().reverse())
        }),
        ("too many devices", {
            Box::new(|page| page["devices"] = (0..51).map(numbered).collect())
        }),
    ];
    for (what, edit) in edits {
        let hub = Listed::new().await;
        hub.side().edit = Some(edit);
        let refused = read(&hub, 3).await.map(|_| ()).unwrap_err();
        assert_eq!(refused.code, "HUB_ANSWER_INVALID", "{what}");
        assert_eq!(hub.side().pages.len(), 1, "{what}");
    }
}

#[tokio::test]
async fn a_device_that_breaks_the_hubs_own_rules_is_not_used() {
    for (member, value) in [
        ("id", json!("../status")),
        ("name", json!("")),
        ("name", json!("n".repeat(65))),
        ("name", Value::Null),
        ("keyClass", json!("hardware")),
        ("keyClass", json!("dev")),
        ("capabilities", json!([])),
        ("capabilities", json!(["draft", "read"])),
        ("capabilities", json!(["read", "read"])),
        ("capabilities", json!(["send"])),
        ("confirmedEpoch", Value::Null),
        ("confirmedEpoch", json!(2)),
        ("confirmedEpoch", json!(4)),
        ("revoked", json!(true)),
        ("revoked", json!("false")),
        ("pairedAt", json!(-1)),
        ("pairedAt", json!(9_007_199_254_740_992_u64)),
        ("spkiSha256", json!("B".repeat(64))),
        ("approvalKey", json!("A".repeat(122))),
        ("trusted", json!(true)),
    ] {
        let hub = Listed::new().await;
        hub.change(CANDIDATE, member, value.clone());
        let refused = read(&hub, 3).await.map(|_| ()).unwrap_err();
        assert_eq!(refused.code, "HUB_ANSWER_INVALID", "{member}: {value}");
    }
    let hub = Listed::new().await;
    for member in ["keyClass", "confirmedEpoch", "approvalKey"] {
        hub.side().edit = Some(Box::new(move |page| {
            page["devices"][2].as_object_mut().unwrap().remove(member);
        }));
        assert!(read(&hub, 3).await.is_err(), "without {member}");
    }
}

#[tokio::test]
async fn a_list_without_an_end_is_given_up() {
    let hub = Listed::new().await;
    hub.side().devices = (0..100).map(numbered).collect();
    hub.side().page = 1;
    let refused = read(&hub, 3).await.map(|_| ()).unwrap_err();
    assert_eq!(refused.code, "DEVICE_LIST_TOO_LONG");
    assert_eq!(hub.side().pages.len(), PAGES);
}

#[tokio::test]
async fn the_hubs_own_refusal_is_kept() {
    let hub = Listed::new().await;
    hub.hub.state().refused = Some(("pageDevices", "HUB_UNREACHABLE"));
    let refused = read(&hub, 3).await.map(|_| ()).unwrap_err();
    assert_eq!(refused, Failure::refused("HUB_UNREACHABLE"));
}
