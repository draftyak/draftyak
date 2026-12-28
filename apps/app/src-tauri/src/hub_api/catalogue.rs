//! The hub operations that the main window's page may name. Each name stands for a request that is
//! fixed natively, so the page never sends a path, a header, an address or a credential. A name
//! that is missing here is refused, above all everything about admin, approval, bootstrap, pairing
//! and the sign-in relay.

use draftyak_transport::device_request::{DeviceRequest, ExchangeError};

pub(super) const HUB_OPERATION_FORBIDDEN: &str = "HUB_OPERATION_FORBIDDEN";

#[derive(Clone, Copy)]
pub(super) enum Api {
    Device,
    Product,
}

/// One operation a line, in order.
pub(super) const OPERATIONS: &[(&str, Api)] = &[
    ("acknowledgeSchedulingNotice", Api::Product),
    ("cancelOutboxItem", Api::Product),
    ("discardDraft", Api::Product),
    ("getAccount", Api::Product),
    ("getCurrentDraft", Api::Product),
    ("getMessageBody", Api::Product),
    ("getOutboxItem", Api::Product),
    ("getOwnerSettings", Api::Product),
    ("getSchedulingNotice", Api::Product),
    ("listConversationDrafts", Api::Product),
    ("listPlugins", Api::Product),
    ("pageAccounts", Api::Product),
    ("pageAudit", Api::Product),
    ("pageConversations", Api::Product),
    ("pageDevices", Api::Product),
    ("pageDraftRevisions", Api::Product),
    ("pageMessages", Api::Product),
    ("pageOutboxItems", Api::Product),
    ("pageScheduledSends", Api::Product),
    ("putOwnerSettings", Api::Product),
    ("requestDraftSend", Api::Product),
    ("saveDraftRevision", Api::Product),
    ("scheduling", Api::Device),
    ("scheduling-outbox", Api::Device),
    ("startReplyDraft", Api::Product),
    ("status", Api::Device),
    ("sync-pause", Api::Device),
];

pub(super) fn request(
    operation: &str,
    id: Option<&str>,
    before: Option<&str>,
    body: Option<&str>,
) -> Result<DeviceRequest, &'static str> {
    let (_, api) = OPERATIONS
        .iter()
        .find(|(name, _)| *name == operation)
        .ok_or(HUB_OPERATION_FORBIDDEN)?;
    let body = body.map(str::as_bytes);
    match api {
        Api::Product => DeviceRequest::product(operation, id, before, body),
        Api::Device if before.is_none() => DeviceRequest::new(operation, id, body),
        Api::Device => Err(ExchangeError::InvalidRequest),
    }
    .map_err(ExchangeError::code)
}
