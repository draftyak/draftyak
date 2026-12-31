//! Keep-awake and resume. The hub knows its scheduled sends, so it says until when the computer must
//! stay awake; this side holds it awake and lets go at that time, when that hub exits and at Quit.
//! After each wake it reports [`PowerReport::Resumed`], which the app passes on to the hub.

#[cfg(feature = "desktop")]
pub(crate) mod native;
pub mod rule;

use std::io;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rule::{Ended, HoldRule, Moment, Step};

/// The longest wait between two looks at the clocks, so a hold ends soon after a clock change.
const LONGEST_WAIT: Duration = Duration::from_secs(5);
const STOP_WAIT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PowerFailure {
    /// The system's policy said no.
    Refused,
    Unavailable,
}

/// A hold that lasts until `guard` is dropped.
pub struct KeptAwake {
    pub guard: Box<dyn Send>,
    /// `false` when the desktop may still put the computer to sleep.
    pub confirmed: bool,
}

/// The system's side of keep-awake and resume.
pub trait PowerLayer: Send {
    fn hold(&mut self) -> Result<KeptAwake, PowerFailure>;
    /// Calls `resumed` once after each wake for the rest of the process.
    fn listen(&mut self, resumed: Box<dyn Fn() + Send + Sync>) -> Result<(), PowerFailure>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PowerReport {
    /// Without a listener the hub still notices a wake by its own clock check, only later.
    NotListening(PowerFailure),
    Held,
    /// The system holds, but the desktop may still put the computer to sleep.
    Unconfirmed,
    /// Not fatal: the send's lateness window still covers a computer that slept.
    NotHeld(PowerFailure),
    Ended(Ended),
    Resumed,
}

impl PowerReport {
    /// The code to log, for the reports that name a failure.
    pub fn failure_code(self) -> Option<&'static str> {
        match self {
            Self::Unconfirmed => Some("KEEP_AWAKE_UNCONFIRMED"),
            Self::NotHeld(PowerFailure::Refused) => Some("KEEP_AWAKE_REFUSED"),
            Self::NotHeld(PowerFailure::Unavailable) => Some("KEEP_AWAKE_UNAVAILABLE"),
            Self::NotListening(_) => Some("RESUME_LISTENER_UNAVAILABLE"),
            Self::Held | Self::Ended(_) | Self::Resumed => None,
        }
    }
}

enum Order {
    KeepAwake { run: u64, until_ms: Option<u64> },
    HubExited { run: u64 },
    Resumed,
    Quit(Sender<()>),
}

/// Keep-awake and resume on a thread of their own, until [`Power::quit`] or drop.
pub struct Power(Sender<Order>);

impl Power {
    /// `report` runs on that thread, so it must not block: a hold couldn't end meanwhile.
    pub fn start(
        mut layer: Box<dyn PowerLayer>,
        report: impl Fn(PowerReport) + Send + 'static,
    ) -> io::Result<Self> {
        let (orders, received) = mpsc::channel();
        let wakes = orders.clone();
        thread::Builder::new().name("power".into()).spawn(move || {
            let resumed = Box::new(move || {
                let _ = wakes.send(Order::Resumed);
            });
            if let Err(failure) = layer.listen(resumed) {
                report(PowerReport::NotListening(failure));
            }
            Holder {
                layer,
                report,
                rule: HoldRule::default(),
                held: None,
                started: Instant::now(),
            }
            .run(&received);
        })?;
        Ok(Self(orders))
    }

    /// A `keepAwake` frame from the hub's start number `run`.
    pub fn keep_awake(&self, run: u64, until_ms: Option<u64>) {
        let _ = self.0.send(Order::KeepAwake { run, until_ms });
    }

    pub fn hub_exited(&self, run: u64) {
        let _ = self.0.send(Order::HubExited { run });
    }

    /// Ends any hold and refuses later ones. Returns once that is done, or after five seconds; the
    /// system drops the hold of a process that ends anyway.
    pub fn quit(&self) {
        let (done, ended) = mpsc::channel();
        if self.0.send(Order::Quit(done)).is_ok() {
            let _ = ended.recv_timeout(STOP_WAIT);
        }
    }
}

impl Drop for Power {
    fn drop(&mut self) {
        self.quit();
    }
}

struct Holder<R> {
    layer: Box<dyn PowerLayer>,
    report: R,
    rule: HoldRule,
    held: Option<Box<dyn Send>>,
    started: Instant,
}

impl<R: Fn(PowerReport)> Holder<R> {
    fn run(mut self, orders: &Receiver<Order>) {
        loop {
            let order = match self.rule.left(self.now()) {
                Some(left) => orders.recv_timeout(left.min(LONGEST_WAIT)),
                None => orders.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            let step = match order {
                Ok(Order::KeepAwake { run, until_ms }) => {
                    let now = self.now();
                    self.rule.keep_awake(run, until_ms, now)
                }
                Ok(Order::HubExited { run }) => self.rule.hub_exited(run),
                Ok(Order::Resumed) => {
                    (self.report)(PowerReport::Resumed);
                    Step::Nothing
                }
                Ok(Order::Quit(done)) => {
                    let step = self.rule.quit();
                    self.take(step);
                    let _ = done.send(());
                    return;
                }
                Err(RecvTimeoutError::Timeout) => Step::Nothing,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            self.take(step);
            let now = self.now();
            let step = self.rule.check(now);
            self.take(step);
        }
    }

    fn take(&mut self, step: Step) {
        match step {
            Step::Nothing => {}
            Step::Hold => match self.layer.hold() {
                Ok(KeptAwake { guard, confirmed }) => {
                    self.held = Some(guard);
                    if confirmed {
                        (self.report)(PowerReport::Held);
                    } else {
                        self.rule.unconfirmed();
                        (self.report)(PowerReport::Unconfirmed);
                    }
                }
                Err(failure) => {
                    self.held = None;
                    self.rule.not_held();
                    (self.report)(PowerReport::NotHeld(failure));
                }
            },
            Step::Release(why) => {
                self.held = None;
                (self.report)(PowerReport::Ended(why));
            }
        }
    }

    fn now(&self) -> Moment {
        Moment {
            wall_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |since| since.as_millis() as u64),
            running: self.started.elapsed(),
        }
    }
}

#[cfg(test)]
mod tests;
