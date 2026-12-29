//! What the owner wants and the hub can't know, such as an address. The owner enters it in the
//! approval window, and the hub's record has to repeat it exactly.

use draftyak_protocol::statements::pair_confirm::DeviceCapability;
use serde_json::{Value, json};

use super::Kind;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Wanted {
    /// Every right that a device has afterwards.
    Rights(Vec<DeviceCapability>),
}

impl Wanted {
    /// Its member in the request, and in the record as well.
    pub(super) fn member(&self) -> &'static str {
        match self {
            Self::Rights(_) => "capabilities",
        }
    }

    pub(super) fn value(&self) -> Value {
        match self {
            Self::Rights(rights) => json!(rights),
        }
    }

    /// Stands in for the value of `kind` until the owner entered one, so that the rest of a request
    /// can be checked. `None` for a kind that takes no value.
    pub(super) fn sample(kind: Kind) -> Option<Self> {
        match kind {
            Kind::DeviceCapabilities => Some(Self::Rights(vec![DeviceCapability::Read])),
            _ => None,
        }
    }
}
