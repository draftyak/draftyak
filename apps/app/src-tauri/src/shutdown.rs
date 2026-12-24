//! The end of the hub this app runs. Quit, the end of the session, an installer and the event loop's
//! own end all come through [`Ending`], so the hub is stopped once and no hold outlives it.

#[cfg(feature = "desktop")]
pub(crate) mod native;

use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::thread;
use std::time::Duration;

use crate::power::Power;
use crate::tray::hub::HubLink;

/// How long running work may take to finish, as the hub itself allows it.
pub const DRAIN: Duration = Duration::from_secs(10);
/// A closing session leaves an app about five seconds.
pub const SESSION_DRAIN: Duration = Duration::from_secs(4);
/// What the hub's processes get beyond the drain to go.
const MARGIN: Duration = Duration::from_secs(5);

pub const HUB_STOP_UNCONFIRMED: &str = "HUB_STOP_UNCONFIRMED";

pub struct Ending {
    hub: Arc<dyn HubLink>,
    power: Arc<Power>,
    first: Box<dyn Fn() + Send + Sync>,
    outcome: Mutex<Option<Result<(), &'static str>>>,
}

impl Ending {
    pub fn new(hub: Arc<dyn HubLink>, power: Arc<Power>) -> Self {
        Self {
            hub,
            power,
            first: Box::new(|| {}),
            outcome: Mutex::new(None),
        }
    }

    /// What has to happen before the hub is stopped. It must not wait.
    pub fn first(mut self, first: Box<dyn Fn() + Send + Sync>) -> Self {
        self.first = first;
        self
    }

    /// Stops the hub and lets the computer sleep again. Whoever comes later waits for the first and
    /// gets its outcome. A hub that doesn't answer can't hold the app: when the app's process ends,
    /// the pipe the hub lives on closes too.
    pub fn run(&self, drain: Duration) -> Result<(), &'static str> {
        let mut outcome = self.outcome.lock().unwrap_or_else(PoisonError::into_inner);
        *outcome.get_or_insert_with(|| {
            (self.first)();
            let stopped = self.stop(drain);
            self.power.quit();
            stopped
        })
    }

    fn stop(&self, drain: Duration) -> Result<(), &'static str> {
        let (sender, stopped) = mpsc::channel();
        let hub = self.hub.clone();
        thread::Builder::new()
            .name("hub-stop".into())
            .spawn(move || {
                let _ = sender.send(hub.stop(drain));
            })
            .map_err(|_| HUB_STOP_UNCONFIRMED)?;
        stopped
            .recv_timeout(drain + MARGIN)
            .unwrap_or(Err(HUB_STOP_UNCONFIRMED))
    }
}

#[cfg(test)]
pub(crate) mod tests;
