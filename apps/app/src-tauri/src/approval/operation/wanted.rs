//! What the owner wants and the hub can't know, such as an address. The owner enters it in the
//! approval window, and the hub's record has to repeat it exactly.

use draftyak_protocol::statements::pair_confirm::DeviceCapability;
use serde_json::{Value, json};

use super::Kind;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Wanted {
    /// One more address where devices reach the hub, with its port.
    Address(String),
    /// Every address that new pairing codes name, in the order that devices try them.
    Addresses(Vec<String>),
    /// Every right that a device has afterwards.
    Rights(Vec<DeviceCapability>),
    /// The public age key that the files of an export are encrypted to.
    Recipient(String),
}

impl Wanted {
    /// Its member in the request, and in the record as well.
    pub(super) fn member(&self) -> &'static str {
        match self {
            Self::Address(_) => "address",
            Self::Addresses(_) => "addresses",
            Self::Rights(_) => "capabilities",
            Self::Recipient(_) => "recipient",
        }
    }

    pub(super) fn value(&self) -> Value {
        match self {
            Self::Address(text) | Self::Recipient(text) => json!(text),
            Self::Addresses(addresses) => json!(addresses),
            Self::Rights(rights) => json!(rights),
        }
    }

    /// Stands in for the value of `kind` until the owner entered one, so that the rest of a request
    /// can be checked. `None` for a kind that takes no value.
    pub(super) fn sample(kind: Kind) -> Option<Self> {
        Some(match kind {
            Kind::BindAddressAdd => Self::Address("127.0.0.1:1024".into()),
            Kind::AdvertisedAddressesSet => Self::Addresses(Vec::new()),
            Kind::DeviceCapabilities => Self::Rights(vec![DeviceCapability::Read]),
            Kind::DataExport => Self::Recipient(format!("age1{}", "q".repeat(58))),
            _ => return None,
        })
    }
}
