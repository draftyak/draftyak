use draftyak_protocol::device_api::events::{HeldSend, OUTBOX_HELD_EVENT, held_send};
use serde_json::{Value, json};

const ACCOUNT: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

fn event(kind: &str, ids: Value) -> Value {
    json!({"type":"event","cursor":"next","kind":kind,"ids":ids})
}

#[test]
fn a_held_send_names_its_account_and_then_its_item() {
    assert_eq!(
        held_send(&event(OUTBOX_HELD_EVENT, json!([ACCOUNT]))),
        Some(HeldSend {
            account_id: ACCOUNT.into(),
            outbox_id: None
        })
    );
    assert_eq!(
        held_send(&event(OUTBOX_HELD_EVENT, json!([ACCOUNT, OUTBOX]))),
        Some(HeldSend {
            account_id: ACCOUNT.into(),
            outbox_id: Some(OUTBOX.into())
        })
    );
}

#[test]
fn any_other_frame_is_only_a_change() {
    for ids in [
        json!([]),
        json!([ACCOUNT, OUTBOX, "01ARZ3NDEKTSV4RRFFQ69G5FAX"]),
        json!([ACCOUNT, ACCOUNT]),
        json!([ACCOUNT, Value::Null]),
        json!([ACCOUNT.to_lowercase()]),
        json!(ACCOUNT),
        json!({"account":ACCOUNT}),
    ] {
        assert_eq!(
            held_send(&event(OUTBOX_HELD_EVENT, ids.clone())),
            None,
            "{ids}"
        );
    }
    for kind in ["outbox.changed", "outbox.held.late", "outbox.held\n", ""] {
        assert_eq!(held_send(&event(kind, json!([ACCOUNT]))), None, "{kind:?}");
    }
    let mut explained = event(OUTBOX_HELD_EVENT, json!([ACCOUNT]));
    explained["reason"] = json!("skew");
    assert_eq!(held_send(&explained), None);
    for frame in [
        json!({"type":"ready","cursor":"next"}),
        json!({"type":"reset","reason":"epoch_changed"}),
        json!([event(OUTBOX_HELD_EVENT, json!([ACCOUNT]))]),
        Value::Null,
    ] {
        assert_eq!(held_send(&frame), None, "{frame}");
    }
}
