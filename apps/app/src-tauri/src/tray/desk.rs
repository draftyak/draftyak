//! Keeps the tray in step with the hub, on a thread of its own because each read may have to wait.

use std::io;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::Duration;

use draftyak_protocol::scheduled_summary::parse_scheduled_summary;

use super::Log;
use super::hub::{HubLink, HubState};
use super::view::{Awake, Facts, View, view};
use crate::autostart::Autostart;

const EVERY: Duration = Duration::from_secs(30);

/// The system's tray.
pub trait TrayMenu: Send {
    fn show(&mut self, view: &View);
}

enum Order {
    Refresh,
    ChangePause,
    ChangeAutostart,
    Awake(Awake),
    Stop,
}

/// A handle to the tray's thread. It ends with [`Desk::stop`] or once every handle is gone.
#[derive(Clone)]
pub struct Desk(Sender<Order>);

impl Desk {
    pub fn start(
        hub: Arc<dyn HubLink>,
        autostart: Arc<Autostart>,
        menu: Box<dyn TrayMenu>,
        log: Log,
    ) -> io::Result<Self> {
        Self::start_every(EVERY, hub, autostart, menu, log)
    }

    pub(super) fn start_every(
        every: Duration,
        hub: Arc<dyn HubLink>,
        autostart: Arc<Autostart>,
        menu: Box<dyn TrayMenu>,
        log: Log,
    ) -> io::Result<Self> {
        let (orders, received) = mpsc::channel();
        thread::Builder::new().name("tray".into()).spawn(move || {
            let facts = Facts {
                hub: hub.state(),
                summary: None,
                awake: Awake::NotAsked,
                pause_failed: false,
                autostart: autostart.shown(),
            };
            Keeper {
                hub,
                autostart,
                menu,
                log,
                facts,
                settled: None,
            }
            .run(every, &received);
        })?;
        Ok(Self(orders))
    }

    /// Reads the hub again now: it changed, the computer woke, or the user opened the tray.
    pub fn refresh(&self) {
        let _ = self.0.send(Order::Refresh);
    }

    /// Pauses sync if the tray shows it running, and the other way round.
    pub fn change_pause(&self) {
        let _ = self.0.send(Order::ChangePause);
    }

    /// Turns starting at sign-in off if the tray shows it on, and the other way round.
    pub fn change_autostart(&self) {
        let _ = self.0.send(Order::ChangeAutostart);
    }

    pub fn awake(&self, awake: Awake) {
        let _ = self.0.send(Order::Awake(awake));
    }

    pub fn stop(&self) {
        let _ = self.0.send(Order::Stop);
    }
}

struct Keeper {
    hub: Arc<dyn HubLink>,
    autostart: Arc<Autostart>,
    menu: Box<dyn TrayMenu>,
    log: Log,
    facts: Facts,
    /// Whether a hub ran here when autostart last looked at its entry.
    settled: Option<bool>,
}

impl Keeper {
    fn run(mut self, every: Duration, orders: &Receiver<Order>) {
        let mut shown = view(&self.facts);
        self.menu.show(&shown);
        self.read();
        let mut ticked = false;
        loop {
            let now = view(&self.facts);
            // A click moves the tick by itself, so a choice that failed has to move it back.
            if now != shown || ticked {
                self.menu.show(&now);
                shown = now;
            }
            let first = match orders.recv_timeout(every) {
                Ok(order) => order,
                Err(RecvTimeoutError::Timeout) => Order::Refresh,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            // Everything that piled up during a slow read needs only one more.
            let (mut again, mut pause) = (false, false);
            ticked = false;
            for order in std::iter::once(first).chain(orders.try_iter()) {
                match order {
                    Order::Refresh => again = true,
                    Order::ChangePause => pause = true,
                    Order::ChangeAutostart => {
                        self.change_autostart();
                        ticked = true;
                    }
                    Order::Awake(awake) => self.facts.awake = awake,
                    Order::Stop => return,
                }
            }
            if pause && let Some(summary) = &self.facts.summary {
                let paused = !summary.scheduling().sync_paused;
                self.facts.pause_failed = self.hub.pause_sync(paused).is_err();
                again = true;
            } else if again {
                self.facts.pause_failed = false;
            }
            if again {
                self.read();
            }
        }
    }

    fn read(&mut self) {
        let state = self.hub.state();
        self.facts.hub = state;
        self.facts.summary = match state {
            HubState::Running => self
                .hub
                .scheduled_summary()
                .ok()
                .and_then(|answer| parse_scheduled_summary(&answer)),
            HubState::Elsewhere | HubState::Starting | HubState::Opening | HubState::Stopped => {
                None
            }
        };
        let here = Some(state != HubState::Elsewhere);
        if self.settled != here {
            self.settled = here;
            self.note(self.autostart.started(here == Some(true)));
        }
        self.facts.autostart = self.autostart.shown();
    }

    fn change_autostart(&mut self) {
        self.note(self.autostart.choose(!self.facts.autostart.on));
        self.facts.autostart = self.autostart.shown();
    }

    fn note(&self, result: Result<(), &'static str>) {
        if let Err(code) = result {
            (self.log)(code);
        }
    }
}
