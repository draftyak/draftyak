//! The form in front of an operation that needs something from the owner, such as an address. The
//! main window can't fill it in, and the hub is asked only for a value that fits.

use std::{collections::BTreeMap, net::SocketAddr, sync::Arc};

use serde_json::json;

use super::{
    differing::Differing,
    panel::{AdminPanel, CLOSE, Timer, button},
};
use crate::approval::{
    admin_confirm::{Approver, explain},
    operation::{Asked, Kind, Refusal, right, wanted::Wanted},
    panel::{Block, Form, Next, Panel, Press, Style, Work},
};

const CONTINUE: &str = "continue";
const VALUE: &str = "value";
const RIGHTS: [&str; 5] = ["read", "draft", "organize", "approve", "admin"];

pub struct WantedPanel {
    hub: Arc<dyn Approver>,
    timer: Timer,
    differing: Differing,
    asked: Asked,
    ticked: BTreeMap<String, bool>,
    problem: Option<String>,
}

impl WantedPanel {
    /// A device that may not ask for this hears so before anything is filled in.
    pub async fn open(
        hub: Arc<dyn Approver>,
        timer: Timer,
        differing: Differing,
        asked: Asked,
    ) -> Result<Self, &'static str> {
        let status = hub.device_status().await.map_err(|failure| failure.code)?;
        asked
            .check_device(status.confirmed, &status.capabilities)
            .map_err(Refusal::code)?;
        Ok(Self {
            hub,
            timer,
            differing,
            asked,
            ticked: BTreeMap::new(),
            problem: None,
        })
    }

    async fn operation(&self, press: &Press) -> Result<AdminPanel, &'static str> {
        let wanted = entered(self.asked.kind(), press).ok_or(Refusal::Request.code())?;
        let asked = self.asked.clone().with(wanted).map_err(Refusal::code)?;
        let (hub, timer) = (self.hub.clone(), self.timer.clone());
        AdminPanel::open(hub, timer, self.differing.clone(), asked).await
    }

    fn blocks(&self) -> Vec<Block> {
        let entry = |label, hint, max| Block::Entry {
            name: VALUE,
            label,
            hint: Some(hint),
            max,
        };
        let (text, fields) = match self.asked.kind() {
            Kind::BindAddressAdd => (
                "Devices reach the hub at an address of the computer that it runs on. Enter one \
                 that the hub's computer has in your network, and a port that no other program \
                 uses there.",
                vec![entry(
                    "Address and port",
                    "For example 192.168.1.20:7443 or [fd00::20]:7443",
                    64,
                )],
            ),
            Kind::AdvertisedAddressesSet => (
                "A pairing code tells a new device where the hub is. Enter the addresses in the \
                 order in which a device should try them, with spaces between them. Leave the \
                 field empty to name none of them.",
                vec![entry(
                    "Addresses with their ports",
                    "For example 192.168.1.20:7443 hub.example.com:7443",
                    2_100,
                )],
            ),
            Kind::DeviceCapabilities => (
                "Tick everything that this device may do afterwards, also what it may do now. \
                 Approving can't be added here. A device gets that only when it is paired.",
                RIGHTS.iter().filter_map(|name| self.tick(name)).collect(),
            ),
            _ => return Vec::new(),
        };
        let mut blocks = vec![Block::Text { text: text.into() }];
        blocks.extend(fields);
        blocks
    }

    fn tick(&self, name: &'static str) -> Option<Block> {
        Some(Block::Check {
            name,
            label: format!("It may {}", right(name)?),
            detail: None,
            required: false,
            on: self.ticked.get(name) == Some(&true),
        })
    }
}

/// An IP address in the one spelling that the contract takes. A name only has to be in small
/// letters.
fn spelled(address: &str) -> String {
    address
        .parse::<SocketAddr>()
        .map_or_else(|_| address.to_ascii_lowercase(), |ip| ip.to_string())
}

/// The value that `kind` takes, from what was typed or ticked.
fn entered(kind: Kind, press: &Press) -> Option<Wanted> {
    let typed = press.typed.get(VALUE).map_or("", |typed| typed.trim());
    match kind {
        Kind::BindAddressAdd => Some(Wanted::Address(spelled(typed))),
        Kind::AdvertisedAddressesSet => {
            let addresses = typed.split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ';'));
            let addresses = addresses.filter(|address| !address.is_empty());
            Some(Wanted::Addresses(addresses.map(spelled).collect()))
        }
        Kind::DeviceCapabilities => {
            let ticked = |name: &&&str| press.checks.get(**name) == Some(&true);
            let rights: Vec<&&str> = RIGHTS.iter().filter(ticked).collect();
            serde_json::from_value(json!(rights))
                .ok()
                .map(Wanted::Rights)
        }
        _ => None,
    }
}

/// What a refusal means for the value that was entered.
fn trouble(kind: Kind, code: &'static str) -> String {
    match (kind, code) {
        (Kind::BindAddressAdd, "OPERATION_REQUEST_INVALID") => {
            "Enter one IP address and a port from 1024 to 65535, such as 192.168.1.20:7443."
        }
        (Kind::BindAddressAdd, "INVALID_REQUEST") => {
            "The hub can't open this address. Its computer has to have the address right now, and \
             one that is kept for special uses is never opened. An older hub can't do this at all."
        }
        (Kind::BindAddressAdd, "STALE") => {
            "The hub can't open this address. It is open already, another program uses the port, \
             or the hub has eight addresses, which is the most."
        }
        (Kind::AdvertisedAddressesSet, "OPERATION_REQUEST_INVALID") => {
            "Enter up to eight different addresses, each with its port, such as 192.168.1.20:7443."
        }
        (Kind::AdvertisedAddressesSet, "INVALID_REQUEST") => {
            "The hub can't put this into a code. An IP address has to be open at the hub with \
             this port, a name needs the port of an open address, and together they have to fit \
             into one code. An older hub can't do this at all."
        }
        (Kind::AdvertisedAddressesSet, "STALE") => {
            "New pairing codes name exactly these addresses already."
        }
        (Kind::DeviceCapabilities, "OPERATION_REQUEST_INVALID") => "Tick at least one box.",
        (Kind::DeviceCapabilities, "STALE") => {
            "The device can't get exactly these rights. Tick all that it has now and at least one \
             more. It can only change settings if it also approves, and approving can't be added \
             here."
        }
        (Kind::DeviceCapabilities, "NOT_FOUND") => "The hub doesn't know this device any more.",
        _ => return explain(code),
    }
    .to_owned()
}

impl Panel for WantedPanel {
    fn form(&self) -> Form {
        Form {
            title: self.asked.kind().title(),
            blocks: self.blocks(),
            problem: self.problem.clone(),
            buttons: vec![
                button(CONTINUE, "Continue", Style::Main),
                button(CLOSE, "Cancel", Style::Plain),
            ],
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            match press.action.as_str() {
                CLOSE => return Next::Close,
                CONTINUE => match self.operation(&press).await {
                    Ok(panel) => return Next::Open(Box::new(panel)),
                    Err(code) => self.problem = Some(trouble(self.asked.kind(), code)),
                },
                _ => {}
            }
            self.ticked = press.checks;
            Next::Again
        })
    }
}

#[cfg(test)]
mod tests;
