//! The way from the main window's button to the file: a hub in memory, the real approval form and a
//! real folder.

use std::{
    env, fs,
    future::pending,
    path::PathBuf,
    process,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU32, AtomicUsize, Ordering},
    },
    time::Duration,
};

use draftyak_protocol::{
    device_api::backup::BACKUP_PART_BYTES, hash::sha256_hex, jcs, sign::base64url_encode,
};
use draftyak_transport::{
    device_request::DeviceStatus,
    statements::{PreparedStatement, SignedStatement},
};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::spawn_blocking, time::timeout};
use zeroize::Zeroizing;

use super::{Backup, Refusal, Snapshot};
use crate::{
    admin::{
        Reach,
        panel::{CLOSE, tests::press},
    },
    approval::{
        admin_confirm::{Answer, Approver, Failure, Names, tests::PIN},
        panel::Panel,
    },
    pairing_hub::{EventStream, OpenWindow, PairingHub, tests::Pairing},
    transport_adapter::tests::DEVICE,
};

mod bundled_hub;

const CONFIRM: &str = "confirm";
const CANARY: &str = "dytest-chosen-folder";
const PATIENCE: Duration = Duration::from_secs(60);

struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = env::temp_dir().join(format!("{CANARY}-{}-{number}", process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn is_empty(&self) -> bool {
        fs::read_dir(&self.0).unwrap().next().is_none()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Held {
    bytes: Vec<u8>,
    /// What the hub was asked for, by the offset of a part.
    asked: Vec<Option<u64>>,
    /// Gives no part any more, and no refusal either.
    stuck: bool,
    /// Knows no backup, as after a restart.
    empty: bool,
    deleted: bool,
}

/// The paired hub, which also has the file of an approved backup.
#[derive(Clone)]
struct Hub {
    paired: Pairing,
    held: Arc<Mutex<Held>>,
}

impl Hub {
    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().unwrap()
    }

    fn file(&self, id: &str) -> Result<Value, &'static str> {
        let mut held = self.held();
        held.asked.push(None);
        if held.empty {
            return Err("NOT_FOUND");
        }
        Ok(json!({
            "state": "ready", "id": id, "device": DEVICE, "remainingMs": 3_600_000,
            "byteLength": held.bytes.len(), "sha256": sha256_hex(&held.bytes),
        }))
    }

    fn part(&self, body: &[u8]) -> Value {
        let request = jcs::parse_strict(body).unwrap();
        let mut held = self.held();
        let (offset, length) = (request["offset"].as_u64().unwrap(), held.bytes.len() as u64);
        held.asked.push(Some(offset));
        held.deleted = offset == length;
        let end = length.min(offset + BACKUP_PART_BYTES);
        let part = usize::try_from(offset).unwrap()..usize::try_from(end).unwrap();
        json!({
            "id": request["id"], "offset": offset,
            "data": base64url_encode(&held.bytes[part]),
        })
    }
}

impl Approver for Hub {
    fn names(&self) -> Result<Names, Failure> {
        self.paired.names()
    }
    fn device_status(&self) -> Answer<'_, DeviceStatus> {
        self.paired.device_status()
    }
    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<&'a [u8]>,
    ) -> Answer<'a, Zeroizing<Vec<u8>>> {
        let answer = match route {
            "backup-file" => self.file(id.unwrap()),
            "backup-part" if self.held().stuck => return Box::pin(pending()),
            "backup-part" => Ok(self.part(body.unwrap())),
            _ => return self.paired.ask(route, id, body),
        };
        Box::pin(async move {
            let answer = answer.map_err(Failure::refused)?;
            Ok(Zeroizing::new(answer.to_string().into_bytes()))
        })
    }
    fn sign(&self, statement: &PreparedStatement) -> Result<SignedStatement, Failure> {
        self.paired.sign(statement)
    }
}

impl PairingHub for Hub {
    fn open_window<'a>(&'a self, body: &'a [u8]) -> Answer<'a, Box<dyn OpenWindow>> {
        self.paired.open_window(body)
    }
    fn listen(&self, after: Option<String>) -> Answer<'_, Box<dyn EventStream>> {
        self.paired.listen(after)
    }
}

type Place = Result<PathBuf, Refusal>;

/// This computer: its windows, and the folders of the profile and of the user.
struct Desk<H = Hub> {
    hub: H,
    backup: Arc<Backup>,
    panels: Arc<Mutex<Vec<Box<dyn Panel>>>>,
    places: mpsc::UnboundedSender<Place>,
    /// How many dialogs are open.
    dialogs: Arc<AtomicUsize>,
    chosen: Folder,
    _profile: Folder,
}

/// One open dialog, until nobody waits for it.
struct Dialog(Arc<AtomicUsize>);

impl Drop for Dialog {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Desk {
    async fn new() -> Self {
        let hub = Hub {
            paired: Pairing::new().await,
            held: Arc::default(),
        };
        hub.held().bytes = vec![7; usize::try_from(BACKUP_PART_BYTES).unwrap() + 5];
        let client = Arc::new(hub.clone());
        Self::at(hub, client)
    }

    fn asked(&self) -> Vec<Option<u64>> {
        self.hub.held().asked.clone()
    }
}

impl<H> Desk<H> {
    fn at(hub: H, client: Arc<dyn PairingHub>) -> Self {
        let panels: Arc<Mutex<Vec<Box<dyn Panel>>>> = Arc::default();
        let window = panels.clone();
        let reach = Reach::new(
            move || Some(client.clone()),
            move |panel| {
                window.lock().unwrap().push(panel);
                Ok(())
            },
        );
        let (places, answers) = mpsc::unbounded_channel::<Place>();
        let answers = Arc::new(tokio::sync::Mutex::new(answers));
        let dialogs = Arc::new(AtomicUsize::new(0));
        let (profile, open) = (Folder::new(), dialogs.clone());
        let own = profile.0.clone();
        let backup = Backup::new(
            reach,
            move |name| {
                assert!(name.starts_with("DraftYak backup 2") && name.ends_with(".dyb"));
                open.fetch_add(1, Ordering::SeqCst);
                let (answers, dialog) = (answers.clone(), Dialog(open.clone()));
                Box::pin(async move {
                    let place = answers.lock().await.recv().await.unwrap();
                    drop(dialog);
                    place
                })
            },
            |from, to| fs::rename(from, to),
            move || Some(own.clone()),
        );
        Self {
            hub,
            backup: Arc::new(backup),
            panels,
            places,
            dialogs,
            chosen: Folder::new(),
            _profile: profile,
        }
    }

    fn target(&self) -> PathBuf {
        self.chosen.0.join("mine.dyb")
    }

    async fn start(&self) -> Result<(), &'static str> {
        self.backup.clone().start().await
    }

    /// Presses a button of the form that opened last.
    async fn press(&self, action: &str, pin: Option<&str>) {
        let mut panel = self.panels.lock().unwrap().pop().unwrap();
        panel.press(press(action, pin)).await;
        self.panels.lock().unwrap().push(panel);
    }

    async fn approve(&self) {
        self.start().await.unwrap();
        self.press(CONFIRM, Some(PIN)).await;
    }

    async fn until(&self, step: &str, code: Option<&str>) -> Snapshot {
        let mut changes = self.backup.changes();
        let reached = async {
            loop {
                let now = self.backup.snapshot();
                let text = serde_json::to_string(&now).unwrap();
                assert!(!text.contains(CANARY) && !text.contains("01JAZ3"), "{text}");
                if now.step == step && now.code == code {
                    return now;
                }
                changes.changed().await.unwrap();
            }
        };
        let reached = timeout(PATIENCE, reached).await;
        reached.unwrap_or_else(|_| panic!("{:?} instead of {step}", self.backup.snapshot()))
    }
}

#[tokio::test]
async fn a_backup_begins_with_the_pin_and_ends_with_the_file() {
    let desk = Desk::new().await;
    let idle = Snapshot {
        step: "idle",
        percent: None,
        silent: false,
        code: None,
        last: None,
    };
    assert_eq!(desk.backup.snapshot(), idle);
    assert!(!desk.backup.is_running());
    desk.start().await.unwrap();
    desk.press(CONFIRM, Some("000000")).await;
    assert_eq!(desk.backup.snapshot().step, "approving", "a wrong PIN");
    assert!(desk.backup.is_running());
    assert!(desk.asked().is_empty());

    let before = jiff::Timestamp::now().as_millisecond();
    desk.press(CONFIRM, Some(PIN)).await;
    desk.until("choosing", None).await;
    assert!(desk.backup.is_running());
    assert_eq!(desk.start().await, Err("BACKUP_BUSY"));
    desk.places.send(Ok(desk.target())).unwrap();
    let saved = desk.until("idle", Some("BACKUP_SAVED")).await;
    assert!(!desk.backup.is_running());
    assert!(saved.last.unwrap() >= before);
    assert!(fs::read(desk.target()).unwrap() == desk.hub.held().bytes);

    // The file is safe before the hub hears that it may delete its own.
    let deleted = async {
        while !desk.hub.held().deleted {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    timeout(PATIENCE, deleted).await.unwrap();
    let length = desk.hub.held().bytes.len() as u64;
    assert_eq!(
        desk.asked(),
        [None, Some(0), Some(BACKUP_PART_BYTES), Some(length)]
    );
}

#[tokio::test]
async fn closing_the_approval_backs_up_nothing() {
    let desk = Desk::new().await;
    desk.start().await.unwrap();
    // Pressing the button again opens a new window, and the first one closes.
    desk.start().await.unwrap();
    desk.panels.lock().unwrap().remove(0).closed();
    assert_eq!(desk.backup.snapshot().step, "approving");
    desk.press(CLOSE, None).await;
    assert_eq!(desk.backup.snapshot().step, "idle");
    desk.hub.paired.hub.state().refused = Some(("new-operation", "UNAVAILABLE"));
    assert_eq!(desk.start().await, Err("UNAVAILABLE"));
    assert_eq!(desk.backup.snapshot().step, "idle");
    assert!(desk.asked().is_empty());
}

#[tokio::test]
async fn an_approval_whose_answer_was_lost_is_followed_when_the_hub_took_it() {
    let desk = Desk::new().await;
    desk.start().await.unwrap();
    desk.hub.paired.hub.state().lost = Some(("admin", false));
    desk.press(CONFIRM, Some(PIN)).await;
    assert_eq!(desk.backup.snapshot().step, "approving", "it still stands");

    desk.hub.paired.hub.state().lost = Some(("admin", true));
    desk.press(CONFIRM, Some(PIN)).await;
    desk.until("choosing", None).await;
    desk.backup.stop();
    desk.until("idle", Some("BACKUP_STOPPED")).await;

    desk.hub.held().empty = true;
    desk.approve().await;
    desk.until("idle", Some("BACKUP_NOT_MADE")).await;
    assert_eq!(desk.dialogs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_backup_without_a_place_waits_until_its_user_chooses_again() {
    let desk = Desk::new().await;
    assert_eq!(desk.backup.choose_again(), Err("BACKUP_NOT_WAITING"));
    desk.approve().await;
    for (refusal, code) in [
        (Refusal::NoPlace, "BACKUP_NO_PLACE"),
        (Refusal::NoDialog, "BACKUP_NO_DIALOG"),
    ] {
        desk.places.send(Err(refusal)).unwrap();
        desk.until("waiting", Some(code)).await;
        assert_eq!(desk.start().await, Err("BACKUP_BUSY"));
        desk.backup.choose_again().unwrap();
        // The second press of an impatient user opens no second dialog.
        assert_eq!(desk.backup.choose_again(), Err("BACKUP_NOT_WAITING"));
    }
    desk.places.send(Ok(desk.target())).unwrap();
    desk.until("idle", Some("BACKUP_SAVED")).await;
    assert!(desk.target().exists());
}

#[tokio::test]
async fn calling_it_off_closes_the_dialog_and_ends_a_silent_transfer() {
    let desk = Desk::new().await;
    desk.approve().await;
    desk.until("choosing", None).await;
    desk.backup.stop();
    desk.until("idle", Some("BACKUP_STOPPED")).await;
    assert_eq!(desk.dialogs.load(Ordering::SeqCst), 0);

    desk.hub.held().stuck = true;
    desk.approve().await;
    desk.places.send(Ok(desk.target())).unwrap();
    let saving = desk.until("saving", None).await;
    assert_eq!(saving.percent, Some(0));
    desk.backup.stop();
    desk.until("idle", Some("BACKUP_STOPPED")).await;
    assert!(desk.chosen.is_empty());
}

#[tokio::test]
async fn the_end_of_the_app_waits_until_the_unfinished_file_is_gone() {
    let desk = Desk::new().await;
    desk.backup.end(PATIENCE);
    desk.hub.held().stuck = true;
    desk.approve().await;
    desk.places.send(Ok(desk.target())).unwrap();
    desk.until("saving", None).await;
    assert!(!desk.chosen.is_empty());
    let backup = desk.backup.clone();
    spawn_blocking(move || backup.end(PATIENCE)).await.unwrap();
    assert!(desk.chosen.is_empty());
}

#[cfg(feature = "desktop")]
#[test]
fn a_file_that_has_the_name_already_stays() {
    use super::desktop::place;

    let folder = Folder::new();
    let (from, to) = (folder.0.join("whole.part"), folder.0.join("mine.dyb"));
    fs::write(&from, "new").unwrap();
    fs::write(&to, "mine").unwrap();
    let refused = place(&from, &to).unwrap_err();
    assert_eq!(refused.kind(), std::io::ErrorKind::AlreadyExists);
    assert_eq!(fs::read(&to).unwrap(), b"mine");
    fs::remove_file(&to).unwrap();
    place(&from, &to).unwrap();
    assert_eq!(fs::read(&to).unwrap(), b"new");
    assert!(!from.exists());
}
