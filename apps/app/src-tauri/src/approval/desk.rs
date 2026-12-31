//! The one matter in the approval window: its panel, the form on show and that form's number.
//! Every change takes the next number, so a press can't be mistaken for one on another form.
//!
//! A panel's own code never runs while the desk is locked, because the event loop reads from it.

use std::{
    mem,
    sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

use serde::Serialize;

use super::{
    life::Life,
    panel::{Block, Form, Next, Panel, Press, Style},
    render::{
        Moment,
        page::{CLOCK, Page, REVIEW, document, json},
    },
    time::{Clock, obstacle},
};

/// Nothing is open, or it closed while the press ran.
pub const PANEL_CLOSED: &str = "PANEL_CLOSED";
/// The number isn't the one of the form on show.
pub const PANEL_CHANGED: &str = "PANEL_CHANGED";
/// Another press is still running.
pub const PANEL_BUSY: &str = "PANEL_BUSY";
/// The form took another one's place, and nobody can have read it yet.
pub const PANEL_TOO_SOON: &str = "PANEL_TOO_SOON";
/// The window already shows another matter.
pub const APPROVAL_WINDOW_BUSY: &str = "APPROVAL_WINDOW_BUSY";
/// The form doesn't offer the action, or has it switched off.
pub const PANEL_ACTION_REFUSED: &str = "PANEL_ACTION_REFUSED";
/// A name the form doesn't have, or a value outside its limits.
pub const PANEL_INPUT_REFUSED: &str = "PANEL_INPUT_REFUSED";
/// A box that a main button needs isn't ticked.
pub const PANEL_CHECK_REQUIRED: &str = "PANEL_CHECK_REQUIRED";

const SECOND: Duration = Duration::from_secs(1);
/// So long on show, a form with nothing left to do counts as read.
const READ: Duration = Duration::from_secs(5);

/// What a new panel must not end.
#[derive(Clone, Copy)]
enum Spare {
    Nothing,
    /// A press that is still running.
    Press,
    /// Whatever is open.
    Matter,
}

/// What a press or a refresh leaves behind.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum After {
    /// Whatever is open stays open.
    Stay,
    /// The matter is done and nothing else took its place.
    Close,
}

struct Open {
    /// The number this panel came with. It stays while the panel's forms take new ones.
    matter: u64,
    form: Arc<Form>,
    /// Away while a press or a refresh has it.
    panel: Option<Box<dyn Panel>>,
    press: Option<Life>,
    /// Something changed at the hub since the panel was last asked.
    news: bool,
    /// It took another matter's place, and no press of its own has followed yet. What the owner
    /// types or clicks may still be meant for the one before.
    replaced: bool,
    /// When the page first had the form on show.
    seen: Option<Instant>,
}

impl Open {
    fn was_shown_for(&self, time: Duration) -> bool {
        self.seen.is_some_and(|since| since.elapsed() >= time)
    }

    /// A panel that is away is closed by whoever has it.
    fn end(self) {
        if let Some(press) = self.press {
            press.end();
        }
        if let Some(mut panel) = self.panel {
            panel.closed();
        }
    }
}

struct State {
    serial: u64,
    open: Option<Open>,
    /// The window on screen, by its own number.
    window: Option<u64>,
    windows: u64,
    attended: bool,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
    pause: Duration,
}

/// All clones share one desk.
#[derive(Clone)]
pub struct Desk(Arc<Shared>);

impl Default for Desk {
    fn default() -> Self {
        Self::asking_every(SECOND)
    }
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
enum Shown<'a> {
    Empty {
        serial: u64,
    },
    Open {
        serial: u64,
        busy: bool,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        replaced: bool,
        form: &'a Form,
    },
}

#[derive(Serialize)]
struct Tick {
    serial: u64,
    busy: bool,
    /// Whether the clock has switched the main button off.
    blocked: bool,
    #[serde(flatten)]
    moment: Option<Moment>,
}

fn check(form: &Form, press: &Press, clock: &Clock) -> Result<(), &'static str> {
    let button = form
        .buttons
        .iter()
        .find(|button| button.enabled && button.action == press.action)
        .ok_or(PANEL_ACTION_REFUSED)?;
    let fits = |value: &str, max: usize| {
        value.chars().count() <= max && !value.chars().any(char::is_control)
    };
    let typed = press.typed.iter().all(|(name, value)| {
        form.blocks.iter().any(|block| match block {
            Block::Secret {
                name: own,
                digits,
                max,
                ..
            } => {
                own == name
                    && fits(value, *max)
                    && (!digits || value.bytes().all(|byte| byte.is_ascii_digit()))
            }
            Block::Entry { name: own, max, .. } => own == name && fits(value, *max),
            _ => false,
        })
    });
    let ticks = press.checks.keys().all(|name| {
        form.blocks
            .iter()
            .any(|block| matches!(block, Block::Check { name: own, .. } if own == name))
    });
    if !typed || !ticks {
        return Err(PANEL_INPUT_REFUSED);
    }
    if button.style == Style::Main {
        if let Some(obstacle) = form
            .review()
            .and_then(|review| obstacle(review, clock.now()))
        {
            return Err(obstacle.code());
        }
        let missing = form.blocks.iter().any(|block| {
            matches!(block, Block::Check { name, required: true, .. }
                if press.checks.get(*name) != Some(&true))
        });
        if missing {
            return Err(PANEL_CHECK_REQUIRED);
        }
    }
    Ok(())
}

impl Desk {
    /// `pause` lies between two looks at a panel that is waiting.
    pub fn asking_every(pause: Duration) -> Self {
        Self(Arc::new(Shared {
            state: Mutex::new(State {
                serial: 0,
                open: None,
                window: None,
                windows: 0,
                attended: false,
            }),
            changed: Condvar::new(),
            pause,
        }))
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Puts `panel` on show and returns its first form's number. What was there is closed first. A
    /// press that still runs in it is dropped, and its panel closed as soon as that has ended.
    pub fn open(&self, panel: Box<dyn Panel>) -> u64 {
        self.put(panel, Spare::Nothing).unwrap_or_default()
    }

    /// Like [`Self::open`], but while a press is running it is `panel` that is closed.
    pub fn offer(&self, panel: Box<dyn Panel>) -> Result<u64, &'static str> {
        self.put(panel, Spare::Press)
    }

    /// Like [`Self::open`], but while anything is open it is `panel` that is closed.
    pub fn open_if_free(&self, panel: Box<dyn Panel>) -> Result<u64, &'static str> {
        self.put(panel, Spare::Matter)
    }

    fn put(&self, mut panel: Box<dyn Panel>, spare: Spare) -> Result<u64, &'static str> {
        let form = Arc::new(panel.form());
        let mut replaced = false;
        let mut state = self.lock();
        loop {
            let refusal = state.open.as_ref().and_then(|open| match spare {
                Spare::Matter => Some(APPROVAL_WINDOW_BUSY),
                Spare::Press if open.press.is_some() => Some(PANEL_BUSY),
                Spare::Press | Spare::Nothing => None,
            });
            if let Some(refusal) = refusal {
                drop(state);
                panel.closed();
                return Err(refusal);
            }
            let Some(old) = state.open.take() else {
                break;
            };
            replaced |= !(old.form.is_over() && old.was_shown_for(READ));
            state.serial += 1;
            drop(state);
            old.end();
            state = self.lock();
        }
        state.serial += 1;
        let serial = state.serial;
        state.open = Some(Open {
            matter: serial,
            form,
            panel: Some(panel),
            press: None,
            news: false,
            replaced,
            seen: None,
        });
        drop(state);
        self.0.changed.notify_all();
        Ok(serial)
    }

    /// Ends whatever is open and returns the empty desk's number.
    pub fn clear(&self) -> u64 {
        let (old, serial) = {
            let mut state = self.lock();
            state.serial += 1;
            (state.open.take(), state.serial)
        };
        if let Some(old) = old {
            old.end();
        }
        self.0.changed.notify_all();
        serial
    }

    /// Ends the matter whose form has this number, also while a press runs in it.
    pub fn close(&self, serial: u64) -> Result<(), &'static str> {
        let old = {
            let mut state = self.lock();
            if state.serial != serial {
                return Err(PANEL_CHANGED);
            }
            state.serial += 1;
            state.open.take()
        };
        if let Some(old) = old {
            old.end();
        }
        self.0.changed.notify_all();
        Ok(())
    }

    /// Takes a press on the form with this number, once. A press that is refused never reaches the
    /// panel.
    pub fn press(&self, serial: u64, press: Press, clock: &Clock) -> Result<Pressed, &'static str> {
        // A refresh has the panel only for a moment.
        let away = |state: &mut State| {
            state
                .open
                .as_ref()
                .is_some_and(|open| open.panel.is_none() && open.press.is_none())
        };
        let (mut state, _) = self
            .0
            .changed
            .wait_timeout_while(self.lock(), SECOND, away)
            .unwrap_or_else(PoisonError::into_inner);
        let shown = state.serial;
        let open = state.open.as_mut().ok_or(PANEL_CLOSED)?;
        if serial != shown {
            return Err(PANEL_CHANGED);
        }
        if open.panel.is_none() {
            return Err(PANEL_BUSY);
        }
        if open.replaced && !open.was_shown_for(SECOND) {
            return Err(PANEL_TOO_SOON);
        }
        check(&open.form, &press, clock)?;
        let life = Life::default();
        open.press = Some(life.clone());
        Ok(Pressed {
            held: Held {
                desk: self.clone(),
                matter: open.matter,
                panel: open.panel.take(),
            },
            life,
            press,
        })
    }

    /// Something changed at the hub. The open panel is asked about it, beside the caller.
    pub fn hub_changed(&self) {
        if let Some(open) = self.lock().open.as_mut() {
            open.news = true;
        }
        self.0.changed.notify_all();
    }

    /// The form on show and its number.
    pub fn shown(&self) -> Option<(u64, Arc<Form>)> {
        let state = self.lock();
        let form = state.open.as_ref()?.form.clone();
        Some((state.serial, form))
    }

    /// A new window comes on screen: the end of an earlier one no longer counts.
    pub fn enter(&self) -> u64 {
        let mut state = self.lock();
        state.windows += 1;
        state.window = Some(state.windows);
        state.windows
    }

    pub fn has_window(&self) -> bool {
        self.lock().window.is_some()
    }

    /// The window with this number is gone, and what was open in it is over.
    pub fn leave(&self, window: u64) {
        let old = {
            let mut state = self.lock();
            if state.window != Some(window) {
                return;
            }
            state.window = None;
            state.serial += 1;
            state.open.take()
        };
        if let Some(old) = old {
            old.end();
        }
        self.0.changed.notify_all();
    }

    /// Gives the window up when nothing is open in it. Its owner then closes it.
    pub fn leave_empty(&self) -> bool {
        let mut state = self.lock();
        state.open.is_none() && state.window.take().is_some()
    }

    /// The rounds in which the open panel is asked again, for a thread of its own. `None` when they
    /// are already being made.
    pub fn attend(&self) -> Option<Rounds> {
        let mut state = self.lock();
        if mem::replace(&mut state.attended, true) {
            return None;
        }
        Some(Rounds {
            desk: self.clone(),
            over: false,
        })
    }

    fn settle(&self, mut held: Held, next: Option<Next>) -> After {
        let form = match next {
            None => None,
            Some(Next::Again) => held.panel.as_ref().map(|panel| panel.form()),
            Some(Next::Open(other)) => {
                if let Some(mut old) = held.panel.replace(other) {
                    old.closed();
                }
                held.panel.as_ref().map(|panel| panel.form())
            }
            // Dropping what is held closes the panel and ends its matter.
            Some(Next::Close) => return held.end(),
        };
        let mut state = self.lock();
        let Some(open) = state
            .open
            .as_mut()
            .filter(|open| open.matter == held.matter)
        else {
            drop(state);
            return held.end();
        };
        open.panel = held.panel.take();
        if open.press.take().is_some() {
            open.replaced = false;
        }
        if let Some(form) = form {
            // News of a finished matter needn't be read before another one takes its place.
            if !(open.form.is_over() && form.is_over()) {
                open.seen = None;
            }
            open.form = Arc::new(form);
            state.serial += 1;
        }
        drop(state);
        self.0.changed.notify_all();
        After::Stay
    }

    fn tick(&self, clock: &Clock) -> Option<Page> {
        let (serial, open) = {
            let state = self.lock();
            let open = state.open.as_ref();
            let open = open.map(|open| (open.form.clone(), open.press.is_some()));
            (state.serial, open)
        };
        let review = open.as_ref().and_then(|(form, _)| form.review());
        json(&Tick {
            serial,
            busy: open.as_ref().is_some_and(|(_, busy)| *busy),
            blocked: review.is_some_and(|review| obstacle(review, clock.now()).is_some()),
            moment: review.map(|review| Moment::new(review, clock)),
        })
    }

    fn answer(&self) -> Option<Page> {
        let (serial, open) = {
            let mut state = self.lock();
            let open = state.open.as_mut().map(|open| {
                open.seen.get_or_insert_with(Instant::now);
                (open.form.clone(), open.press.is_some(), open.replaced)
            });
            (state.serial, open)
        };
        json(&match &open {
            None => Shown::Empty { serial },
            Some((form, busy, replaced)) => Shown::Open {
                serial,
                busy: *busy,
                replaced: *replaced,
                form,
            },
        })
    }

    /// What is at one of the window's paths.
    pub fn page(&self, path: &str, clock: &Clock) -> Option<Page> {
        match path {
            REVIEW => self.answer(),
            CLOCK => self.tick(clock),
            _ => document(path),
        }
    }
}

/// A panel that is away from the desk. If its owner is dropped before it brings the panel back, by
/// a panic too, the matter is over.
struct Held {
    desk: Desk,
    matter: u64,
    panel: Option<Box<dyn Panel>>,
}

impl Held {
    fn end(mut self) -> After {
        self.finish()
    }

    fn finish(&mut self) -> After {
        let Some(mut panel) = self.panel.take() else {
            return After::Stay;
        };
        panel.closed();
        let mut state = self.desk.lock();
        let own = state
            .open
            .as_ref()
            .is_some_and(|open| open.matter == self.matter);
        if own {
            state.open = None;
            state.serial += 1;
        }
        drop(state);
        self.desk.0.changed.notify_all();
        if own { After::Close } else { After::Stay }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.finish();
    }
}

/// A press that was taken. Until it has run, the form takes no other.
#[must_use = "dropping a press ends its matter"]
pub struct Pressed {
    held: Held,
    life: Life,
    press: Press,
}

impl Pressed {
    /// Runs the panel's work. If the matter ends first, the work is dropped and changes nothing.
    pub async fn run(self) -> Result<After, &'static str> {
        let Self {
            mut held,
            life,
            press,
        } = self;
        let next = match held.panel.as_mut() {
            Some(panel) => life.run(panel.press(press)).await,
            None => None,
        };
        let Some(next) = next else {
            held.end();
            return Err(PANEL_CLOSED);
        };
        let desk = held.desk.clone();
        Ok(desk.settle(held, Some(next)))
    }
}

/// Asks the open panel again: every second while it is waiting, and after each change at the hub.
/// Ends when nothing is open.
pub struct Rounds {
    desk: Desk,
    over: bool,
}

impl Iterator for Rounds {
    type Item = After;

    fn next(&mut self) -> Option<After> {
        let shared = self.desk.0.clone();
        let due = Instant::now() + shared.pause;
        let mut state = self.desk.lock();
        loop {
            let Some(open) = state.open.as_mut() else {
                // Under the same lock, so that the next panel starts its own rounds.
                state.attended = false;
                self.over = true;
                return None;
            };
            let left = due.saturating_duration_since(Instant::now());
            let waiting = open.panel.is_some() && open.form.waiting;
            if open.panel.is_some() && (open.news || (waiting && left.is_zero())) {
                open.news = false;
                let mut held = Held {
                    desk: self.desk.clone(),
                    matter: open.matter,
                    panel: open.panel.take(),
                };
                drop(state);
                let next = held.panel.as_mut().and_then(|panel| panel.refresh());
                return Some(self.desk.settle(held, next));
            }
            state = if waiting {
                let (state, _) = shared
                    .changed
                    .wait_timeout(state, left)
                    .unwrap_or_else(PoisonError::into_inner);
                state
            } else {
                shared
                    .changed
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner)
            };
        }
    }
}

impl Drop for Rounds {
    fn drop(&mut self) {
        if !self.over {
            self.desk.lock().attended = false;
        }
    }
}

#[cfg(test)]
mod tests;
