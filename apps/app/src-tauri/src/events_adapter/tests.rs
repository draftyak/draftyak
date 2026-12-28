//! Synthetic hubs only; every stream is a real pinned one on this machine.

use std::{
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use draftyak_protocol::device_api::check_route_response_bytes;
use draftyak_transport::{device_events::DeviceEvent, key_store::testing::TestStore};
use serde_json::json;
use tokio::{sync::watch, task::JoinHandle, time::timeout};

use super::{
    DIRECT_BYTES, HUB_EVENTS_TOO_SLOW, PATIENCE, Page, Streams, UNREAD, message_bytes, text,
};
use crate::transport_adapter::{
    HubClient,
    tests::{
        PROFILE,
        hub::{Hub, HubKey},
        opened, paired,
    },
};

const READY: &str = r#"{"cursor":"one","type":"ready"}"#;

fn event(cursor: u64) -> String {
    format!(r#"{{"cursor":"{cursor}","ids":[],"kind":"draft.updated","type":"event"}}"#)
}

/// A page that keeps its frames, and leaves the first questions about them unanswered.
#[derive(Default)]
struct FakePage {
    frames: Mutex<Vec<String>>,
    handed: watch::Sender<usize>,
    asked: AtomicU64,
    unanswered: u64,
}
impl Page for FakePage {
    fn frame(&self, text: String) -> Result<(), &'static str> {
        self.frames.lock().unwrap().push(text);
        self.handed.send_modify(|handed| *handed += 1);
        Ok(())
    }
    fn ask(&self, sent: u64, read: watch::Sender<u64>) {
        assert_eq!(self.frames.lock().unwrap().len() as u64, sent);
        if self.asked.fetch_add(1, Ordering::Relaxed) >= self.unanswered {
            read.send_replace(sent);
        }
    }
}
impl FakePage {
    fn blocked() -> Self {
        Self {
            unanswered: u64::MAX,
            ..Self::default()
        }
    }
    fn frames(&self) -> Vec<String> {
        self.frames.lock().unwrap().clone()
    }
    async fn until(&self, frames: usize) {
        let mut handed = self.handed.subscribe();
        handed.wait_for(|handed| *handed >= frames).await.unwrap();
    }
}

struct App {
    client: HubClient,
    streams: Arc<Streams>,
}
impl App {
    async fn with(key: &HubKey, script: serde_json::Value) -> (Self, Hub, [u8; 32]) {
        let records = TestStore::new();
        let (hub, certificate) = paired(&records, PROFILE, key, script).await;
        let app = Self {
            client: HubClient::new(opened(&records, PROFILE).await),
            streams: Arc::default(),
        };
        (app, hub, certificate)
    }
    fn open(&self, page: &Arc<FakePage>) -> JoinHandle<Result<u64, &'static str>> {
        let (client, streams, page) = (self.client.clone(), self.streams.clone(), page.clone());
        tokio::spawn(async move { streams.run(&client, Some("zero"), &*page).await })
    }
}

#[tokio::test]
async fn frames_reach_the_page_in_order_and_in_one_form_until_the_hub_ends_the_stream() {
    let frames = [
        r#"{ "type": "ready", "cursor": "o\u006ee" }"#,
        r#"{"type":"event","cursor":"two","kind":"draft.updated","ids":["01JAZ3W3B6Q8M2V0G5T9K4X7RH"]}"#,
        r#"{"type":"reset","reason":"resync_required"}"#,
    ];
    let (app, hub, _) = App::with(&HubKey::new(), json!([{ "frames": frames }])).await;
    let page = FakePage::default();
    let sent = app.streams.run(&app.client, Some("zero"), &page).await;
    assert_eq!(sent, Ok(3));
    assert_eq!(
        page.frames(),
        [
            READY,
            r#"{"cursor":"two","ids":["01JAZ3W3B6Q8M2V0G5T9K4X7RH"],"kind":"draft.updated","type":"event"}"#,
            r#"{"reason":"resync_required","type":"reset"}"#,
        ]
    );
    assert_eq!(hub.event("stream")["request"], r#"{"after":"zero"}"#);
    assert_eq!(hub.stop().unexpected, 0);
}

#[tokio::test]
async fn a_frame_outside_the_contract_ends_the_stream_before_the_page_sees_it() {
    let frames = [
        READY,
        r#"{"cursor":"two","type":"event","statement":"DYTEST"}"#,
    ];
    let (app, _hub, _) = App::with(&HubKey::new(), json!([{ "frames": frames }])).await;
    let page = FakePage::default();
    let ended = app.streams.run(&app.client, None, &page).await;
    assert_eq!(ended, Err("HUB_ANSWER_INVALID"));
    assert_eq!(page.frames(), [READY]);
}

#[tokio::test]
async fn the_page_goes_on_from_its_cursor_after_a_hub_restart() {
    let key = HubKey::new();
    let script = json!([{ "frames": [READY, event(2)] }]);
    let (app, mut hub, certificate) = App::with(&key, script).await;
    let page = Arc::new(FakePage::default());
    let stream = app.open(&page);
    page.until(2).await;
    hub.drop_connections();
    assert_eq!(stream.await.unwrap(), Err("HUB_DISCONNECTED"));
    assert_eq!(page.frames(), [READY.to_owned(), event(2)]);
    hub.stop();
    let ended = app.streams.run(&app.client, Some("2"), &*page).await;
    assert_eq!(ended, Err("HUB_UNREACHABLE"));

    let script =
        json!([{ "frames": [r#"{"cursor":"2","type":"ready"}"#, event(3)], "then": "close" }]);
    let hub = key.serve(certificate, script);
    let address = hub.address.parse().unwrap();
    app.client.set_local_address(Some(address)).unwrap();
    let ended = app.streams.run(&app.client, Some("2"), &*page).await;
    assert_eq!(ended, Ok(2));
    assert_eq!(page.frames().last(), Some(&event(3)));
    assert_eq!(hub.event("stream")["request"], r#"{"after":"2"}"#);
}

#[tokio::test]
async fn a_device_that_is_revoked_during_its_stream_gets_no_other_one() {
    let script = json!([
        { "frames": [READY, event(2)], "then": "close", "code": 1008 },
        { "status": 403, "text": r#"{"code":"FORBIDDEN"}"# },
    ]);
    let (app, hub, _) = App::with(&HubKey::new(), script).await;
    let page = FakePage::default();
    let ended = app.streams.run(&app.client, None, &page).await;
    assert_eq!(ended, Ok(2));
    let refused = app.streams.run(&app.client, Some("2"), &page).await;
    assert_eq!(refused, Err("HUB_EVENTS_REFUSED"));
    assert_eq!(page.frames(), [READY.to_owned(), event(2)]);
    assert_eq!(hub.stop().accepted, 2);
}

#[tokio::test]
async fn a_page_that_stops_reading_loses_the_stream_with_few_frames_on_their_way() {
    let mut frames = vec![READY.to_owned()];
    frames.extend((0..UNREAD * 2).map(event));
    let (app, hub, _) = App::with(&HubKey::new(), json!([{ "frames": frames }])).await;
    let page = FakePage::blocked();
    let ended = app.streams.run(&app.client, None, &page).await;
    assert_eq!(ended, Err(HUB_EVENTS_TOO_SLOW));
    assert_eq!(page.frames().len() as u64, UNREAD);
    assert!(page.asked.load(Ordering::Relaxed) > 1);
    hub.event("closed");
}

#[tokio::test]
async fn a_page_that_reads_on_gets_everything_also_when_it_lost_a_question() {
    let burst = 1_000;
    let mut frames = vec![READY.to_owned()];
    frames.extend((0..burst).map(event));
    let script = json!([{ "frames": frames, "then": "close" }]);
    let (app, hub, _) = App::with(&HubKey::new(), script).await;
    let page = FakePage {
        unanswered: 1,
        ..FakePage::default()
    };
    let sent = app.streams.run(&app.client, None, &page).await;
    assert_eq!(sent, Ok(burst + 1));
    assert_eq!(page.frames(), frames);
    assert_eq!(page.asked.load(Ordering::Relaxed), burst / UNREAD + 1);
    assert_eq!(hub.event("stream")["request"], r#"{"after":null}"#);
}

#[tokio::test]
async fn a_stopped_or_replaced_stream_is_closed_before_anything_follows_it() {
    let script = json!([{ "frames": [READY] }, { "frames": [READY] }, { "frames": [READY] }]);
    let (app, hub, _) = App::with(&HubKey::new(), script).await;
    app.streams.stop().await;

    let page = Arc::new(FakePage::default());
    let first = app.open(&page);
    page.until(1).await;
    let second = app.open(&page);
    page.until(2).await;
    assert!(first.is_finished());
    assert_eq!(first.await.unwrap(), Ok(1));
    app.streams.stop().await;
    assert_eq!(second.await.unwrap(), Ok(1));

    let third = app.open(&page);
    page.until(3).await;
    app.streams.end();
    assert_eq!(third.await.unwrap(), Ok(1));
    for _ in 0..3 {
        hub.event("closed");
    }
    assert_eq!(hub.stop().accepted, 3);
}

#[tokio::test]
async fn a_stop_waits_for_the_stream_before_it_and_for_no_later_one() {
    let streams = Streams::default();
    let open = streams.open.lock().await;
    let mut stop = pin!(streams.stop());
    assert!(timeout(Duration::from_millis(50), &mut stop).await.is_err());
    streams.next();
    timeout(PATIENCE, stop).await.unwrap();
    drop(open);
}

#[tokio::test]
async fn forgetting_the_hub_ends_the_stream_at_once_also_while_the_page_is_slow() {
    let mut frames = vec![READY.to_owned()];
    frames.extend((1..UNREAD).map(event));
    let script = json!([{ "frames": frames }, { "frames": [READY] }]);
    let (app, hub, _) = App::with(&HubKey::new(), script).await;
    let (slow, quick) = (Arc::new(FakePage::blocked()), Arc::new(FakePage::default()));
    let stream = app.open(&slow);
    slow.until(usize::try_from(UNREAD).unwrap()).await;
    let began = Instant::now();
    let trust = app.client.trust().clone();
    tokio::spawn(async move { trust.forget().await })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(stream.await.unwrap(), Err("HUB_TRUST_CHANGED"));
    assert!(began.elapsed() < PATIENCE);
    assert_eq!(app.open(&quick).await.unwrap(), Err("HUB_NOT_PAIRED"));
    assert_eq!(hub.stop().accepted, 1);
}

#[test]
fn the_largest_frame_is_small_enough_to_need_no_fetch() {
    let largest = |cursor: usize| {
        let written = |text: &str| serde_json::to_string(text).unwrap();
        // The character that grows most when its text becomes text inside JSON once more.
        let widest = (0..128u8)
            .map(char::from)
            .max_by_key(|each| written(&written(&each.to_string())).len())
            .unwrap();
        DeviceEvent::Event {
            cursor: String::from(widest).repeat(cursor),
            kind: "k".repeat(64),
            ids: (0..100)
                .map(|n| format!("01JAZ3W3B6Q8M2V0G5T9K4X{n:03}"))
                .collect(),
        }
    };
    let frame = text(&largest(512)).unwrap();
    assert!(check_route_response_bytes("events", frame.as_bytes()));
    let size = message_bytes(&frame).unwrap();
    assert!((6_000..DIRECT_BYTES).contains(&size), "{size}");

    // The contract already refuses a longer one.
    assert!(!check_route_response_bytes(
        "events",
        frame
            .replacen("\"cursor\":\"", "\"cursor\":\"+", 1)
            .as_bytes()
    ));
    assert_eq!(text(&largest(1024)), Err("HUB_ANSWER_INVALID"));
}
