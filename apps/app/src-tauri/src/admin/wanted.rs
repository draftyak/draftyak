//! The form in front of an operation that needs something from the owner, such as the rights of a
//! device. The main window can't fill it in, and the hub is asked only for a value that fits.

use std::{collections::BTreeMap, sync::Arc};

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
        match self.asked.kind() {
            Kind::DeviceCapabilities => {
                let mut blocks = vec![Block::Text {
                    text:
                        "Tick everything that this device may do afterwards, also what it may do \
                           now. Approving can't be added here. A device gets that only when it is \
                           paired."
                            .into(),
                }];
                blocks.extend(RIGHTS.iter().filter_map(|name| {
                    Some(Block::Check {
                        name,
                        label: format!("It may {}", right(name)?),
                        detail: None,
                        required: false,
                        on: self.ticked.get(*name) == Some(&true),
                    })
                }));
                blocks
            }
            _ => Vec::new(),
        }
    }
}

/// The value that `kind` takes, from what was typed or ticked.
fn entered(kind: Kind, press: &Press) -> Option<Wanted> {
    match kind {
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
