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
/// The two names that the entry can have. The page keeps what was typed into an entry that comes
/// again, and forgets it when the name is another one.
const ENTRIES: [&str; 2] = ["value", "value-again"];
/// Refused before anything is sent.
const SECRET_KEY: &str = "SECRET_KEY_ENTERED";
const RIGHTS: [&str; 5] = ["read", "draft", "organize", "approve", "admin"];

pub struct WantedPanel {
    hub: Arc<dyn Approver>,
    timer: Timer,
    differing: Differing,
    asked: Asked,
    entry: &'static str,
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
            entry: ENTRIES[0],
            ticked: BTreeMap::new(),
            problem: None,
        })
    }

    async fn operation(&self, press: &Press) -> Result<AdminPanel, &'static str> {
        let typed = press.typed.get(self.entry).map_or("", |typed| typed.trim());
        let kind = self.asked.kind();
        if kind == Kind::DataExport && has_secret_key(typed) {
            return Err(SECRET_KEY);
        }
        let wanted = entered(kind, typed, &press.checks).ok_or(Refusal::Request.code())?;
        let asked = self.asked.clone().with(wanted).map_err(Refusal::code)?;
        let (hub, timer) = (self.hub.clone(), self.timer.clone());
        AdminPanel::open(hub, timer, self.differing.clone(), asked).await
    }

    fn blocks(&self) -> Vec<Block> {
        let entry = |label, hint, max| Block::Entry {
            name: self.entry,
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
                 order in which a device should try them, with spaces between them. They take the \
                 place of the whole list so far, so keep the names in it that your devices use. \
                 Leave the field empty to name none of them.",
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
            Kind::DataExport => (
                "The files are encrypted to a public key. Only the secret key that belongs to it \
                 opens them, so keep that one safe and never enter it here.",
                vec![entry(
                    "Public key",
                    "An age key, which starts with age1",
                    128,
                )],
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

/// Whether a secret age key is anywhere in this text, as in a pasted key file.
fn has_secret_key(typed: &str) -> bool {
    let start = b"AGE-SECRET-KEY";
    let mut parts = typed.as_bytes().windows(start.len());
    parts.any(|part| part.eq_ignore_ascii_case(start))
}

/// The value that `kind` takes, from what was typed or ticked.
fn entered(kind: Kind, typed: &str, checks: &BTreeMap<String, bool>) -> Option<Wanted> {
    match kind {
        Kind::BindAddressAdd => Some(Wanted::Address(spelled(typed))),
        Kind::AdvertisedAddressesSet => {
            let addresses = typed.split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ';'));
            let addresses = addresses.filter(|address| !address.is_empty());
            Some(Wanted::Addresses(addresses.map(spelled).collect()))
        }
        Kind::DeviceCapabilities => {
            let ticked = |name: &&&str| checks.get(**name) == Some(&true);
            let rights: Vec<&&str> = RIGHTS.iter().filter(ticked).collect();
            serde_json::from_value(json!(rights))
                .ok()
                .map(Wanted::Rights)
        }
        Kind::DataExport => Some(Wanted::Recipient(typed.to_owned())),
        _ => None,
    }
}

/// What it means when no operation of `kind` is made, above all for the value that was entered.
pub(super) fn trouble(kind: Kind, code: &'static str) -> String {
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
             more. No device gets more than its kind may have. It can only change settings if it \
             also approves, and approving can't be added here."
        }
        (Kind::DeviceCapabilities, "NOT_FOUND") => "The hub doesn't know this device any more.",
        (Kind::DataExport, "OPERATION_REQUEST_INVALID") => {
            "This isn't a public age key. One starts with age1 and has 62 characters."
        }
        (Kind::DataExport, "INVALID_REQUEST") => {
            "The hub didn't take this key. Copy it again, because one character may be wrong. If \
             it is right, this hub can't export yet."
        }
        (Kind::DataExport, "STALE") => {
            "This account can't be exported. It isn't connected, or this hub can't export one of \
             its kind."
        }
        (Kind::DataExport, "NOT_FOUND") => "The hub doesn't know this account any more.",
        (Kind::DataExport, SECRET_KEY) => {
            "There is a secret key in this text. It wasn't sent anywhere and is cleared here. \
             Enter only the public key that belongs to it, which starts with age1."
        }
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
                    Err(code) => {
                        if code == SECRET_KEY {
                            let [first, second] = ENTRIES;
                            self.entry = if self.entry == first { second } else { first };
                        }
                        self.problem = Some(trouble(self.asked.kind(), code));
                    }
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
