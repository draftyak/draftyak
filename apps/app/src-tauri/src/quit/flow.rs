//! What Quit does, step by step. While a hub runs here, only a choice made on the list as it is now
//! ends the app: a list that changed or can't be read any more is shown again first. It carries out
//! nothing itself.

use std::time::Duration;

use draftyak_protocol::scheduled_summary::ScheduledSummary;

use crate::shutdown::DRAIN;

/// The list a user decides on.
#[derive(Clone, Debug)]
pub struct List {
    /// `None` where the hub gave no list, which the page then says.
    pub summary: Option<ScheduledSummary>,
    /// It isn't the one the user last chose on.
    pub changed: bool,
}

#[derive(Clone, Debug)]
pub enum Page {
    Ask(List),
    Stopping,
}

#[derive(Debug)]
pub enum Event {
    /// Quit in the tray or the app's menu, or the last way back into the app closing.
    Asked { hub_here: bool },
    /// The answer to [`Effect::Read`] with the same number.
    Read {
        read: u64,
        summary: Option<ScheduledSummary>,
    },
    /// Keep running, Escape, or the window closed.
    Kept,
    /// Quit anyway on the page with this number.
    Confirmed { page: u64 },
    /// The computer shuts down or an installer needs the app closed, so there is nobody to ask. The
    /// hub gets this long to finish.
    Ends(Duration),
    /// The app's files were replaced, so the new app takes over from this one.
    Replaced,
    /// The hub is stopped, and whether that is certain.
    Stopped(bool),
}

#[derive(Debug)]
pub enum Effect {
    Read(u64),
    Show {
        page: u64,
        content: Page,
    },
    Focus,
    Close,
    /// Stop the hub, and report [`Event::Stopped`] when that is over.
    Stop(Duration),
    Exit(bool),
    /// End the app and start it again.
    Restart,
}

#[derive(Debug, Default)]
enum State {
    #[default]
    Idle,
    Opening {
        read: u64,
    },
    Asking {
        page: u64,
        list: List,
    },
    /// Quit anyway was chosen, and the list is read once more.
    Checking {
        read: u64,
        list: List,
    },
    Stopping {
        restart: bool,
    },
    Done,
}

#[derive(Debug, Default)]
pub struct Flow {
    state: State,
    /// Numbers reads and pages alike, so nothing late is taken for the current one.
    last: u64,
}

impl Flow {
    pub fn on(&mut self, event: Event) -> Vec<Effect> {
        let state = std::mem::take(&mut self.state);
        let (state, effects) = self.next(state, event);
        self.state = state;
        effects
    }

    fn number(&mut self) -> u64 {
        self.last += 1;
        self.last
    }

    fn ask(&mut self, summary: Option<ScheduledSummary>, changed: bool) -> (State, Vec<Effect>) {
        let page = self.number();
        let list = List { summary, changed };
        let content = Page::Ask(list.clone());
        (
            State::Asking { page, list },
            vec![Effect::Show { page, content }],
        )
    }

    fn next(&mut self, state: State, event: Event) -> (State, Vec<Effect>) {
        match (state, event) {
            (State::Done, _) => (State::Done, Vec::new()),
            // A hub that is still there ends with this app's process.
            (State::Stopping { restart: true }, Event::Stopped(_)) => {
                (State::Done, vec![Effect::Restart])
            }
            (State::Stopping { restart: false }, Event::Stopped(certain)) => {
                (State::Done, vec![Effect::Exit(certain)])
            }
            // Whoever closes the computer or installs doesn't want the app back.
            (State::Stopping { .. }, Event::Ends(_)) => {
                (State::Stopping { restart: false }, Vec::new())
            }
            // Sends are already stopped, so there is nothing left to keep.
            (state @ State::Stopping { .. }, _) => (state, Vec::new()),
            (_, Event::Ends(drain)) => (
                State::Stopping { restart: false },
                vec![Effect::Stop(drain)],
            ),
            (State::Idle, Event::Asked { hub_here: false }) => (
                State::Stopping { restart: false },
                vec![Effect::Stop(DRAIN)],
            ),
            // While the Quit window is open, its answer comes first.
            (State::Idle, Event::Replaced) => {
                (State::Stopping { restart: true }, vec![Effect::Stop(DRAIN)])
            }
            (State::Idle, Event::Asked { hub_here: true }) => {
                let read = self.number();
                (State::Opening { read }, vec![Effect::Read(read)])
            }
            (
                State::Opening { read },
                Event::Read {
                    read: done,
                    summary,
                },
            ) if read == done => self.ask(summary, false),
            (State::Asking { page, list }, Event::Confirmed { page: chosen }) if page == chosen => {
                let read = self.number();
                (State::Checking { read, list }, vec![Effect::Read(read)])
            }
            (
                State::Checking { read, list },
                Event::Read {
                    read: done,
                    summary,
                },
            ) if read == done => {
                let same = match (&list.summary, &summary) {
                    (Some(shown), Some(now)) => shown.same_scope(now),
                    (None, None) => true,
                    _ => false,
                };
                if !same {
                    return self.ask(summary, true);
                }
                let show = Effect::Show {
                    page: self.number(),
                    content: Page::Stopping,
                };
                (
                    State::Stopping { restart: false },
                    vec![show, Effect::Stop(DRAIN)],
                )
            }
            (State::Asking { .. } | State::Checking { .. }, Event::Kept) => {
                (State::Idle, vec![Effect::Close])
            }
            (state @ (State::Asking { .. } | State::Checking { .. }), Event::Asked { .. }) => {
                (state, vec![Effect::Focus])
            }
            (state, _) => (state, Vec::new()),
        }
    }
}
