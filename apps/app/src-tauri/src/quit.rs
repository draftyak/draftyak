//! Quit. While this app runs the hub, Quit first shows what would be missed, with Keep running as
//! the default. Quit anyway stops new sends, lets running ones finish and closes the app.

pub mod flow;
#[cfg(feature = "desktop")]
pub(crate) mod native;
pub mod page;
pub mod site;

use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::Duration;

use draftyak_protocol::scheduled_summary::parse_scheduled_summary;

use crate::shutdown::Ending;
use crate::tray::hub::{HubLink, HubState};
use flow::{Effect, Event, Flow, Page};
use site::Choice;

/// The Quit window and the app's windows, all handled off the event loop.
pub trait QuitScreen: Send {
    /// Shows this page, in a new window if there is none yet. `false` if it can't.
    fn show(&mut self, page: u64, content: &Page) -> bool;
    fn focus(&mut self);
    /// Closes the Quit window; the app goes on.
    fn close(&mut self);
    /// Closes every window, waits until they are gone and ends the app. `certain` tells whether the
    /// hub is known to have stopped.
    fn exit(&mut self, certain: bool);
    /// Closes every window as [`Self::exit`] does, and starts the app again in place of this one.
    fn restart(&mut self);
}

/// A handle to Quit's thread. Every call returns at once.
#[derive(Clone)]
pub struct Quit {
    hub: Arc<dyn HubLink>,
    events: Sender<Event>,
    stays_closed: Arc<AtomicBool>,
}

impl Quit {
    pub fn start(
        hub: Arc<dyn HubLink>,
        ending: Arc<Ending>,
        mut screen: Box<dyn QuitScreen>,
    ) -> io::Result<Self> {
        let (events, received) = mpsc::channel();
        let quit = Self {
            hub,
            events,
            stays_closed: Arc::default(),
        };
        let own = quit.clone();
        thread::Builder::new().name("quit".into()).spawn(move || {
            let mut flow = Flow::default();
            for event in received {
                for effect in flow.on(event) {
                    match effect {
                        Effect::Read(read) => own.read(read),
                        Effect::Show { page, content } => {
                            if !screen.show(page, &content) {
                                own.send(Event::Kept);
                            }
                        }
                        Effect::Focus => screen.focus(),
                        Effect::Close => screen.close(),
                        Effect::Stop(drain) => own.stop(ending.clone(), drain),
                        Effect::Exit(certain) => return screen.exit(certain),
                        Effect::Restart => return screen.restart(),
                    }
                }
            }
        })?;
        Ok(quit)
    }

    /// Whether closing the app would stop a hub.
    pub fn guards(&self) -> bool {
        self.hub.state() != HubState::Elsewhere
    }

    pub fn ask(&self) {
        self.send(Event::Asked {
            hub_here: self.guards(),
        });
    }

    pub fn choose(&self, choice: Choice) {
        self.send(match choice {
            Choice::Keep => Event::Kept,
            Choice::QuitAnyway { page } => Event::Confirmed { page },
        });
    }

    /// Closes the app without asking, for a closing session or an installer.
    pub fn end(&self, drain: Duration) {
        self.stays_closed.store(true, Ordering::SeqCst);
        self.send(Event::Ends(drain));
    }

    /// Whether [`Self::end`] was called, which also counts once a new start of the app has begun.
    pub fn stays_closed(&self) -> bool {
        self.stays_closed.load(Ordering::SeqCst)
    }

    /// Lets the hub finish and starts the app again from its new files. Nothing happens while the
    /// owner is asked about Quit, so whoever calls this has to call it again later.
    pub fn restart(&self) {
        self.send(Event::Replaced);
    }

    fn send(&self, event: Event) {
        let _ = self.events.send(event);
    }

    /// Both waits run beside the thread, so Keep running still counts during a slow read.
    fn read(&self, read: u64) {
        let own = self.clone();
        let spawned = thread::Builder::new()
            .name("quit-read".into())
            .spawn(move || {
                let answer = own.hub.scheduled_summary().ok();
                own.send(Event::Read {
                    read,
                    summary: answer.and_then(|answer| parse_scheduled_summary(&answer)),
                });
            });
        if spawned.is_err() {
            self.send(Event::Read {
                read,
                summary: None,
            });
        }
    }

    fn stop(&self, ending: Arc<Ending>, drain: Duration) {
        let own = self.clone();
        let spawned = thread::Builder::new()
            .name("quit-stop".into())
            .spawn(move || own.send(Event::Stopped(ending.run(drain).is_ok())));
        if spawned.is_err() {
            self.send(Event::Stopped(false));
        }
    }
}

#[cfg(test)]
mod tests;
