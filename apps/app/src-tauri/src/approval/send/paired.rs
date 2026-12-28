//! The paired hub's own connection, as the approval of a send uses it.

use std::{pin::Pin, time::Duration};

use draftyak_protocol::statements::send::SendStatement;
use draftyak_transport::{
    device_events::DeviceEvent,
    device_request::DeviceRequest,
    statements::{PreparedStatement, RetainedStatement},
};
use zeroize::Zeroizing;

use super::hub::{Answer, Changes, Failure, Parties, SendHub, Signed};
use crate::{
    transport_adapter::{HubClient, HubError, HubEvents},
    trust::TrustError,
};

const RETRY: Duration = Duration::from_secs(5);

impl From<HubError> for Failure {
    fn from(error: HubError) -> Self {
        Self {
            code: error.code(),
            may_have_applied: error.may_have_applied(),
        }
    }
}
impl From<TrustError> for Failure {
    fn from(error: TrustError) -> Self {
        HubError::from(error).into()
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl SendHub for HubClient {
    fn parties(&self) -> Answer<'_, Parties> {
        Box::pin(async {
            // Stores a later epoch before anything is signed for it.
            self.status().await?;
            let admission = self.trust().admit()?;
            let hub = admission.hub();
            Ok(Parties {
                hub: hex(&hub.identity().hub_pin()),
                device: hub.pairing().device_id().to_owned(),
                epoch: hub.pairing().epoch(),
            })
        })
    }

    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<Zeroizing<Vec<u8>>>,
    ) -> Answer<'a, Vec<u8>> {
        Box::pin(async move {
            let request = DeviceRequest::new(route, id, body.as_ref().map(|body| body.as_slice()))
                .map_err(HubError::Exchange)?;
            drop(body);
            Ok(self.request(&request).await?.body().to_vec())
        })
    }

    fn sign(&self, statement: SendStatement) -> Result<Signed, Failure> {
        let prepared = PreparedStatement::from_statement(RetainedStatement::Send(statement))
            .map_err(|error| Failure {
                code: error.code(),
                may_have_applied: false,
            })?;
        let signed = self.trust().sign(&prepared)?;
        Ok(Signed {
            statement: signed.bytes().to_vec(),
            signature: *signed.signature(),
        })
    }

    fn follow(&self, outbox: &str) -> Box<dyn Changes> {
        Box::new(Following {
            client: self.clone(),
            outbox: outbox.to_owned(),
            events: None,
            heard: false,
            again: false,
            retry: RETRY,
        })
    }
}

struct Following {
    client: HubClient,
    outbox: String,
    events: Option<HubEvents>,
    heard: bool,
    again: bool,
    retry: Duration,
}

impl Changes for Following {
    fn next(&mut self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            loop {
                let Some(events) = self.events.as_mut() else {
                    if self.again {
                        tokio::time::sleep(self.retry).await;
                    }
                    self.again = true;
                    self.events = self.client.events(None).await.ok();
                    continue;
                };
                match events.next().await {
                    Ok(Some(DeviceEvent::Ready { .. })) => {
                        self.heard = true;
                        return;
                    }
                    Ok(Some(DeviceEvent::Event { kind, ids, .. })) => {
                        if kind == "outbox.changed" && ids.contains(&self.outbox) {
                            return;
                        }
                    }
                    // It may be the hub that went, or this device's rights: reading tells.
                    Ok(Some(DeviceEvent::Reset { .. }) | None) | Err(_) => {
                        self.events = None;
                        if std::mem::take(&mut self.heard) {
                            return;
                        }
                    }
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
