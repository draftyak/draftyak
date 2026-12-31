//! What goes on after the last window closes: the tray, Quit, keep-awake and autostart, wired around
//! the one hub this app runs.

use std::io;
use std::sync::Arc;
use std::thread;

use super::Log;
use super::desk::{Desk, TrayMenu};
use super::hub::{HubEvents, HubLink, HubState};
use super::view::{Awake, View};
use crate::autostart::Autostart;
use crate::power::{Power, PowerLayer, PowerReport};
use crate::quit::{Quit, QuitScreen};
use crate::shutdown::{Ending, SESSION_DRAIN};

const RESUME_UNDELIVERED: &str = "RESUME_UNDELIVERED";

/// This system's side.
pub struct System {
    /// `None` where the system has no tray.
    pub menu: Option<Box<dyn TrayMenu>>,
    pub screen: Box<dyn QuitScreen>,
    pub power: Box<dyn PowerLayer>,
    pub autostart: Autostart,
    pub log: Log,
    /// Runs first when the app ends, whatever ends it.
    pub closing: Box<dyn Fn() + Send + Sync>,
    /// Runs after each sleep, wherever the hub is. It never waits.
    pub woken: Box<dyn Fn() + Send + Sync>,
}

pub struct Resident {
    pub desk: Desk,
    pub quit: Quit,
    /// For the first-run screen, whose choice counts before the first hub starts.
    pub autostart: Arc<Autostart>,
    pub has_tray: bool,
    power: Arc<Power>,
    ending: Arc<Ending>,
    log: Log,
}

struct NoTray;

impl TrayMenu for NoTray {
    fn show(&mut self, _view: &View) {}
}

impl Resident {
    pub fn start(hub: Arc<dyn HubLink>, system: System) -> io::Result<Self> {
        let System {
            menu,
            screen,
            power,
            autostart,
            log,
            closing,
            woken,
        } = system;
        let has_tray = menu.is_some();
        let menu = menu.unwrap_or_else(|| Box::new(NoTray));
        let autostart = Arc::new(autostart);
        let desk = Desk::start(hub.clone(), autostart.clone(), menu, log.clone())?;
        let power = {
            let (hub, desk, log) = (hub.clone(), desk.clone(), log.clone());
            Arc::new(Power::start(power, move |report| {
                if let Some(code) = report.failure_code() {
                    log(code);
                }
                match report {
                    PowerReport::Held => desk.awake(Awake::Held),
                    PowerReport::Unconfirmed | PowerReport::NotHeld(_) => {
                        desk.awake(Awake::NotHeld);
                    }
                    PowerReport::Ended(_) => desk.awake(Awake::NotAsked),
                    PowerReport::Resumed => {
                        woken();
                        woke(&hub, &desk, &log);
                    }
                    PowerReport::NotListening(_) => {}
                }
            })?)
        };
        let ending = Arc::new(Ending::new(hub.clone(), power.clone()).first(closing));
        let quit = Quit::start(hub, ending.clone(), screen)?;
        Ok(Self {
            desk,
            quit,
            autostart,
            has_tray,
            power,
            ending,
            log,
        })
    }

    /// The session or the event loop ends now, and nobody can be asked any more.
    pub fn end_now(&self) {
        self.desk.stop();
        if let Err(code) = self.ending.run(SESSION_DRAIN) {
            (self.log)(code);
        }
    }
}

impl HubEvents for Resident {
    fn keep_awake(&self, run: u64, until_ms: Option<u64>) {
        self.power.keep_awake(run, until_ms);
    }

    fn exited(&self, run: u64) {
        self.power.hub_exited(run);
        self.desk.refresh();
    }

    fn changed(&self) {
        self.desk.refresh();
    }
}

/// The hub looks at its clock at once. Telling it may have to wait, so that runs on its own thread:
/// a hold has to end on time meanwhile.
fn woke(hub: &Arc<dyn HubLink>, desk: &Desk, log: &Log) {
    let (hub, own_desk, own_log) = (hub.clone(), desk.clone(), log.clone());
    let spawned = thread::Builder::new()
        .name("resumed".into())
        .spawn(move || {
            if hub.state() == HubState::Running
                && let Err(code) = hub.resumed()
            {
                own_log(code);
            }
            own_desk.refresh();
        });
    if spawned.is_err() {
        log(RESUME_UNDELIVERED);
    }
}

#[cfg(test)]
mod tests;
