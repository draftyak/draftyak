//! A backup from the real hub in `hub-runtime/`, where `scripts/stage-hub.ts` puts it for a debug
//! build.

use draftyak_transport::device_request::DeviceRequest;

use super::*;
use crate::bootstrap::tests::bundled_hub::{Profile, Running, status};

/// This computer with the hub of `profile`, whose owner has chosen the PIN.
async fn owned(profile: &Profile, code: Option<[u8; 20]>) -> (Desk<()>, Running) {
    let app = profile.launch().await;
    let running = profile.start_with(&app, code);
    let hub = running.ready();
    app.ready(hub).await.unwrap();
    status(&app, hub).await;
    let pin = json!({"pin": PIN}).to_string();
    let owner = DeviceRequest::new("bootstrap", None, Some(pin.as_bytes()));
    app.client.request(&owner.unwrap()).await.unwrap();
    (Desk::at((), app.client.clone()), running)
}

/// Whether the hub still has a file for a device.
fn holds_a_copy(profile: &Profile) -> bool {
    let entries = fs::read_dir(profile.data()).unwrap();
    entries
        .map(|entry| entry.unwrap().file_name())
        .any(|name| name.to_string_lossy().starts_with(".backup-delivery-"))
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn the_hub_makes_a_backup_and_keeps_no_copy_once_it_is_saved() {
    let profile = Profile::new();
    let (desk, running) = owned(&profile, Some([7; 20])).await;
    desk.approve().await;
    desk.until("choosing", None).await;
    assert!(holds_a_copy(&profile) && desk.chosen.is_empty());
    desk.places.send(Ok(desk.target())).unwrap();
    let saved = desk.until("idle", Some("BACKUP_SAVED")).await;
    assert!(saved.last.is_some());
    assert!(fs::read(desk.target()).unwrap().starts_with(b"DYBA\x01"));
    let deleted = async {
        while holds_a_copy(&profile) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    timeout(PATIENCE, deleted).await.unwrap();
    running.quit();
}

#[tokio::test]
#[ignore = "needs the staged hub"]
async fn a_hub_without_a_recovery_code_begins_no_backup() {
    let profile = Profile::new();
    let (desk, running) = owned(&profile, None).await;
    assert_eq!(desk.start().await, Err("UNAVAILABLE"));
    assert_eq!(desk.backup.snapshot().step, "idle");
    assert!(!holds_a_copy(&profile));
    running.quit();
}
