//! The form that takes a device's access to the hub away. The main window names the device and
//! nothing more: what is shown comes from the hub's own list, and the PIN goes out once.

use std::sync::Arc;

use draftyak_protocol::{
    hash::sha256_hex, jcs, sign::base64url_decode, statements::pair_confirm::DeviceCapability,
};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{
    Reach,
    devices::{self, Device, DeviceHub},
    panel::{CLOSE, PIN, button, notice, pin_field},
    present,
};
use crate::approval::{
    admin_confirm::{Failure, explain, passing, pin_fits},
    operation::{CLAIMED_NAME, Refusal, fact, hash, moment, noted, rights},
    panel::{Block, Button, Fact, Form, Next, Panel, Press, Style, Tone, Work},
    time::Clock,
};

const REMOVE: &str = "remove";
const INVALID: Failure = Failure::refused("HUB_ANSWER_INVALID");

enum Stage {
    Decide {
        /// No other device can approve. The hub lets this one go because a recovery is running.
        last: bool,
    },
    /// The only device that can approve, and no recovery is running. The hub would refuse.
    Needed,
    /// With the number of messages that need approval again, unless the hub's answer got lost.
    Removed(Option<u64>),
    /// It had lost its access before.
    Gone,
    Refused(&'static str),
    /// The hub's answer got lost. `listed` when its list still shows the device as before.
    Unknown {
        listed: bool,
    },
    Closed,
}

pub struct RemovalPanel {
    hub: Arc<dyn DeviceHub>,
    /// Says in which zone this computer's times are.
    clock: Clock,
    device: Device,
    /// What it may do now, in words.
    rights: String,
    /// It is about this very computer.
    own: bool,
    stage: Stage,
    problem: Option<String>,
}

impl RemovalPanel {
    /// Reads the device `id` from the hub. There is no form without it, nor for a computer that may
    /// not remove devices.
    pub async fn open(
        hub: Arc<dyn DeviceHub>,
        clock: Clock,
        id: &str,
    ) -> Result<Self, &'static str> {
        let status = hub.device_status().await.map_err(|failure| failure.code)?;
        if !status.confirmed {
            return Err(Refusal::Unconfirmed.code());
        }
        // The hub shows its list only to a device that may administer it.
        let needed = [DeviceCapability::Approve, DeviceCapability::Admin];
        if !needed
            .iter()
            .all(|right| status.capabilities.contains(right))
        {
            return Err(Refusal::Capability.code());
        }
        let (device, stage) = find(&*hub, status.epoch, id)
            .await
            .map_err(|failure| failure.code)?;
        Ok(Self {
            own: device.id == status.device_id,
            rights: rights_now(&device).ok_or(Refusal::Layout.code())?,
            hub,
            clock,
            device,
            stage,
            problem: None,
        })
    }

    async fn remove(&mut self, pin: &str) {
        if !pin_fits(pin) {
            self.problem = Some(explain("PIN_FORMAT"));
            return;
        }
        // Built in one piece of memory that is erased, because it holds the PIN.
        let id = self.device.id.as_str();
        let body = [r#"{"device":""#, id, r#"","pin":""#, pin, r#""}"#].concat();
        let body = Zeroizing::new(body);
        let answer = self
            .hub
            .ask("device-revocation", None, Some(body.as_bytes()))
            .await;
        let answer = answer.and_then(|answer| {
            outcome(&answer).ok_or(Failure {
                may_have_applied: true,
                ..INVALID
            })
        });
        match answer {
            Ok(stage) => self.stage = stage,
            Err(failure) if failure.may_have_applied => self.stage = self.read_back().await,
            Err(failure) if passing(failure.code) => {
                let mut problem = explain(failure.code);
                // The hub counts for the owner, whichever device the tries come from.
                if failure.code == "PIN_LOCKED" {
                    problem.push_str(
                        " Wrong tries on every device count, also on the one that you remove here.",
                    );
                }
                self.problem = Some(problem);
            }
            Err(failure) => self.stage = Stage::Refused(failure.code),
        }
    }

    /// After a lost answer. Nothing is sent again: the hub's list tells what became of it.
    async fn read_back(&self) -> Stage {
        let status = match self.hub.device_status().await {
            Ok(status) => status,
            // Every device with access may ask for its own status.
            Err(failure) if self.own && failure.code == "FORBIDDEN" => return Stage::Removed(None),
            Err(_) => return Stage::Unknown { listed: false },
        };
        let devices = devices::read(&*self.hub, status.epoch)
            .await
            .unwrap_or_default();
        match devices.iter().find(|device| device.id == self.device.id) {
            Some(device) if device.revoked => Stage::Removed(None),
            found => Stage::Unknown {
                listed: found.is_some(),
            },
        }
    }

    fn name(&self) -> Fact {
        noted("Name", &self.device.name, CLAIMED_NAME)
    }

    fn facts(&self) -> Block {
        let device = &self.device;
        let approval = base64url_decode(&device.approval_key).unwrap_or_default();
        Block::Facts {
            facts: vec![
                self.name(),
                fact("Rights now", &self.rights),
                hash("Fingerprint of its connection key", &device.spki_sha256),
                hash("Fingerprint of its approval key", &sha256_hex(&approval)),
                moment("Paired since", &json!(device.paired_at), &self.clock),
                fact("Device ID", &device.id),
            ],
        }
    }

    fn question(&self, last: bool) -> Vec<Block> {
        let mut blocks = Vec::new();
        if self.own {
            blocks.push(notice(
                Tone::Warning,
                if last {
                    "This is the computer that you're using now. Afterwards it can't open this hub."
                } else {
                    "This is the computer that you're using now. Afterwards it can't open this \
                     hub. If the hub runs on it, it can never be paired with the hub again. \
                     Otherwise you can pair it again, and another of your devices has to confirm it."
                },
            ));
        }
        if last {
            blocks.push(notice(
                Tone::Danger,
                "No other device can approve anything. After this, only the recovery that is \
                 running now can let a device in again, and that needs the recovery code.",
            ));
        }
        if self.device.capabilities.is_empty() {
            blocks.push(text(
                "This device has no access now. Afterwards nobody can confirm it any more either. \
                 To use it, pair it again.",
            ));
            blocks.push(self.facts());
        } else {
            blocks.push(text(
                "The hub cuts this device off at once. From then on it can't read, approve or \
                 send anything. Your mail stays in the hub, and your other devices keep working.",
            ));
            blocks.push(self.facts());
            blocks.push(text(
                "Messages that were approved on this device and haven't been sent yet need your \
                 approval again. DraftYak can't erase what is on the device itself.",
            ));
            blocks.push(text(if self.own {
                "This can't be undone."
            } else {
                "This can't be undone. To use the device again, pair it again."
            }));
        }
        blocks.push(pin_field());
        blocks
    }

    fn removed(&self, reapproval: Option<u64>) -> Vec<Block> {
        vec![
            if self.own {
                notice(
                    Tone::Warning,
                    "This computer has no access to the hub any more. You can pair it again, \
                     unless the hub runs on it.",
                )
            } else {
                notice(Tone::Info, "This device has no access any more.")
            },
            text(match reapproval {
                Some(0) => "No message needs your approval again.".to_owned(),
                Some(1) => "1 message that was approved on it needs your approval again.".into(),
                Some(count) => {
                    format!("{count} messages that were approved on it need your approval again.")
                }
                None => "The hub's answer got lost, so DraftYak can't say whether messages need \
                         your approval again. Look at the messages that wait to be sent."
                    .into(),
            }),
        ]
    }

    /// What a form says that has nothing left to decide.
    fn result(&self) -> Vec<Block> {
        let again = "DraftYak doesn't ask the hub for this twice. Look at the list of devices \
                     first. If the device still has access there, start again.";
        let mut blocks = match &self.stage {
            Stage::Removed(reapproval) => self.removed(*reapproval),
            Stage::Needed => vec![
                notice(
                    Tone::Warning,
                    "This is the only device that can approve, so the hub doesn't let it go.",
                ),
                text(
                    "Pair another device and confirm it here first. Then you can remove this one.",
                ),
            ],
            Stage::Gone => vec![notice(
                Tone::Info,
                "This device had no access any more. Nothing was changed.",
            )],
            Stage::Refused(code) => vec![notice(Tone::Warning, refused(code))],
            Stage::Unknown { listed: true } => vec![
                notice(
                    Tone::Warning,
                    "The hub's answer got lost, and its list still shows this device as before.",
                ),
                text(again),
            ],
            Stage::Unknown { listed: false } => vec![
                notice(
                    Tone::Warning,
                    "The hub's answer got lost, so it isn't certain whether this device still has \
                     access.",
                ),
                text(again),
            ],
            Stage::Decide { .. } | Stage::Closed => return Vec::new(),
        };
        blocks.push(Block::Facts {
            facts: vec![self.name(), fact("Device ID", &self.device.id)],
        });
        blocks
    }
}

/// The device, and what can be decided about it now.
async fn find(hub: &dyn DeviceHub, epoch: u64, id: &str) -> Result<(Device, Stage), Failure> {
    let devices = devices::read(hub, epoch).await?;
    let approves = |device: &Device| device.capabilities.contains(&DeviceCapability::Approve);
    let others = devices
        .iter()
        .any(|device| device.id != id && approves(device));
    let device = devices
        .into_iter()
        .find(|device| device.id == id)
        .ok_or(Failure::refused("NOT_FOUND"))?;
    let last = approves(&device) && !others;
    let stage = if device.revoked {
        Stage::Gone
    } else if last && !recovering(hub).await? {
        Stage::Needed
    } else {
        Stage::Decide { last }
    };
    Ok((device, stage))
}

fn rights_now(device: &Device) -> Option<String> {
    let held = rights(json!(device.capabilities).as_array()?)?;
    Some(if held.is_empty() { "None".into() } else { held })
}

async fn recovering(hub: &dyn DeviceHub) -> Result<bool, Failure> {
    let answer = match hub.ask("recovery-status", None, None).await {
        // A hub that doesn't know the question yet has no recovery either.
        Err(failure) if failure.code == "NOT_FOUND" => return Ok(false),
        answer => answer?,
    };
    let answer = jcs::parse_strict(&answer).map_err(|_| INVALID)?;
    Ok(!answer["recovery"].is_null())
}

fn outcome(answer: &[u8]) -> Option<Stage> {
    let answer = jcs::parse_strict(answer).ok()?;
    match (&answer["revoked"], answer["reapproval"].as_u64()) {
        (Value::Bool(true), Some(count)) => Some(Stage::Removed(Some(count))),
        (Value::Bool(false), _) => Some(Stage::Gone),
        _ => None,
    }
}

fn refused(code: &'static str) -> String {
    match code {
        // Also the answer of a hub that can't remove devices yet.
        "NOT_FOUND" => {
            "The hub didn't remove this device. It may not be able to do that yet. Look at the \
             list of devices."
        }
        "FORBIDDEN" => {
            "The hub refused this, and nothing was changed. This computer may not remove devices \
             any more, or no other device could approve afterwards."
        }
        _ => return explain(code),
    }
    .to_owned()
}

fn text(text: impl Into<String>) -> Block {
    Block::Text { text: text.into() }
}

impl Panel for RemovalPanel {
    fn form(&self) -> Form {
        let (blocks, buttons): (_, Vec<Button>) = match &self.stage {
            Stage::Decide { last } => (
                self.question(*last),
                vec![
                    button(CLOSE, "Cancel", Style::Plain),
                    button(REMOVE, "Remove access", Style::Danger),
                ],
            ),
            _ => (self.result(), vec![button(CLOSE, "Close", Style::Main)]),
        };
        Form {
            title: "Remove a device's access",
            blocks,
            problem: self.problem.clone(),
            buttons,
            waiting: false,
        }
    }

    fn press(&mut self, mut press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match (press.action.as_str(), &self.stage) {
                (CLOSE, _) => {
                    self.closed();
                    return Next::Close;
                }
                (REMOVE, Stage::Decide { .. }) => {
                    let pin = press.typed.remove(PIN).unwrap_or_default();
                    self.remove(&pin).await;
                }
                _ => {}
            }
            Next::Again
        })
    }

    fn closed(&mut self) {
        self.stage = Stage::Closed;
    }
}

/// Reads the device `id` from the hub and opens the approval window for it.
pub async fn open(hub: Arc<dyn DeviceHub>, reach: Reach, id: String) -> Result<(), &'static str> {
    let panel = RemovalPanel::open(hub, Clock::system(), &id).await?;
    present(&reach, Box::new(panel)).await
}

#[cfg(test)]
mod tests;
