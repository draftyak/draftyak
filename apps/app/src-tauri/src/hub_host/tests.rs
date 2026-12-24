//! Real processes of the scripted hub, synthetic stores and real pinned connections on this machine.

use std::sync::Arc;
use std::time::Duration;

use draftyak_transport::key_store::{StoreError, testing::TestStore};

use super::*;
use crate::sidecar::StartMaterialUnavailable;

#[tokio::test]
async fn a_profile_whose_keys_cannot_be_opened_says_why_and_can_try_again() {
    let records = TestStore::new();
    let broken = Arc::new(Mutex::new(Some(StoreError::Unavailable)));
    let still = broken.clone();
    let host = HubHost::new(
        Parts {
            store: Box::new(move || match *still.lock().unwrap() {
                Some(error) => Err(error),
                None => records.open("dytest-host").map(DeviceStore::from),
            }),
            launch: Box::new(|| Err("DYTEST_NO_HUB")),
            refusal: Box::new(|| None),
            policy: Policy::default(),
        },
        Box::new(|| Err(StartMaterialUnavailable)),
        Box::new(|_, _| Box::pin(async { Ok(()) })),
    )
    .unwrap();
    let mut states = host.watch();
    host.start(Mode::Hub).unwrap();
    assert_eq!(host.start(Mode::Hub), Err(HUB_ALREADY_STARTED));
    let failed = |code: &str| HubPhase::Failed(code.into());
    let within = Duration::from_secs(20);
    timeout(
        within,
        states.wait_for(|state| state.hub == failed("STORE_UNAVAILABLE")),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(host.device(), Device::Locked);
    assert!(host.client().is_none());
    broken.lock().unwrap().take();
    host.retry().unwrap();
    timeout(
        within,
        states.wait_for(|state| state.hub == failed("DYTEST_NO_HUB")),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(host.device(), Device::None);
    assert!(host.client().is_some());
}
