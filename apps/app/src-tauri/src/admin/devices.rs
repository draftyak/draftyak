//! The paired hub's own list of its devices, for a form that is about one of them.

use draftyak_protocol::{
    jcs,
    statements::{common, pair_confirm::DeviceCapability},
};
use draftyak_transport::device_request::DeviceRequest;
use serde::Deserialize;

use crate::{
    approval::admin_confirm::{Answer, Approver, Failure},
    transport_adapter::{HubClient, HubError},
};

/// The most devices on one page of the hub.
const PAGE: usize = 50;
/// Enough for 2000 devices. A list that never ends must not hold a form back for ever.
const PAGES: usize = 40;
const LONGEST_NAME: usize = 64;

/// A hub that also lists its devices, for a device that may administer it.
pub trait DeviceHub: Approver {
    /// One page of the list. It starts after the device with the ID `after`.
    fn device_page<'a>(&'a self, after: Option<&'a str>) -> Answer<'a, Vec<u8>>;
}

impl DeviceHub for HubClient {
    fn device_page<'a>(&'a self, after: Option<&'a str>) -> Answer<'a, Vec<u8>> {
        Box::pin(async move {
            let request = DeviceRequest::product("pageDevices", after, None, None)
                .map_err(HubError::Exchange)?;
            Ok(self.request(&request).await?.body().to_vec())
        })
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
enum KeyClass {
    Keyring,
    Dev,
}

/// A device as the hub lists it. Its name is whatever it called itself.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Device {
    pub id: String,
    pub name: String,
    #[serde(deserialize_with = "Option::deserialize")]
    key_class: Option<KeyClass>,
    /// What it may do now, so nothing before it is confirmed and after its access is gone.
    pub capabilities: Vec<DeviceCapability>,
    #[serde(deserialize_with = "Option::deserialize")]
    confirmed_epoch: Option<u64>,
    pub revoked: bool,
    pub paired_at: u64,
    pub spki_sha256: String,
    pub approval_key: String,
}

impl Device {
    fn fits(&self, epoch: u64) -> bool {
        let current = self.confirmed_epoch == Some(epoch)
            && self.key_class != Some(KeyClass::Dev)
            && !self.revoked;
        common::id(&self.id)
            && (1..=LONGEST_NAME).contains(&self.name.chars().count())
            && self.capabilities.is_sorted_by(|a, b| a < b)
            && self.capabilities.is_empty() != current
            && self
                .confirmed_epoch
                .is_none_or(|confirmed| confirmed <= epoch)
            && self.paired_at <= common::MAX_SAFE
            && common::sha(&self.spki_sha256)
            && common::key(&self.approval_key)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Page {
    epoch: u64,
    devices: Vec<Device>,
    #[serde(deserialize_with = "Option::deserialize")]
    next_id: Option<String>,
}

impl Page {
    fn read(received: &[u8]) -> Option<Self> {
        serde_json::from_value(jcs::parse_strict(received).ok()?).ok()
    }

    /// Whether this page goes on after the device `last`, with each device once and in order.
    fn follows(&self, last: Option<&Device>, epoch: u64) -> bool {
        let ends = self.devices.last().map(|device| &device.id);
        self.epoch == epoch
            && self.devices.len() <= PAGE
            && self.devices.iter().all(|device| device.fits(epoch))
            && last
                .into_iter()
                .chain(&self.devices)
                .is_sorted_by(|a, b| a.id < b.id)
            && (self.next_id.is_none() || self.next_id.as_ref() == ends)
    }
}

/// Every device of the hub, which is at `epoch`.
pub async fn read(hub: &dyn DeviceHub, epoch: u64) -> Result<Vec<Device>, Failure> {
    let mut devices: Vec<Device> = Vec::new();
    for _ in 0..PAGES {
        let received = hub
            .device_page(devices.last().map(|device| device.id.as_str()))
            .await?;
        let page = Page::read(&received)
            .filter(|page| page.follows(devices.last(), epoch))
            .ok_or(Failure::refused("HUB_ANSWER_INVALID"))?;
        devices.extend(page.devices);
        if page.next_id.is_none() {
            return Ok(devices);
        }
    }
    Err(Failure::refused("DEVICE_LIST_TOO_LONG"))
}

#[cfg(test)]
pub(crate) mod tests;
