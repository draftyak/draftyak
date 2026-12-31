//! A form in the approval window. Native code describes it and the page only draws it. A press
//! comes back once, with what was typed, and the page learns nothing that isn't in the form.

use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

use serde::{Serialize, Serializer};
use zeroize::Zeroizing;

use super::{
    render::{View, text::Text},
    snapshot::{Refusal, Review},
    time::Clock,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Info,
    Warning,
    Danger,
}

/// A name and its value. Anything that didn't come from this app's own code goes through
/// [`Text::line`], which marks what can't be seen.
#[derive(Clone, Debug, Serialize)]
pub struct Fact {
    pub label: &'static str,
    pub value: Text,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// A checked item with its rendering. Only the rendering leaves this process.
#[derive(Clone)]
pub struct Item(Arc<(Review, View)>);

impl Item {
    pub fn new(review: Review, clock: &Clock) -> Result<Self, Refusal> {
        let view = View::new(&review, clock)?;
        Ok(Self(Arc::new((review, view))))
    }

    pub fn review(&self) -> &Review {
        &self.0.0
    }

    pub fn view(&self) -> &View {
        &self.0.1
    }
}

impl Serialize for Item {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.view().serialize(serializer)
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Block {
    /// A message in full. Its status and times follow the clock without a new form, and a main
    /// button works only while the message can still be approved.
    Review {
        view: Item,
    },
    Text {
        text: String,
    },
    Notice {
        tone: Tone,
        text: String,
    },
    Facts {
        facts: Vec<Fact>,
    },
    /// Characters that a person compares or writes down, in groups that are read one by one.
    Code {
        label: &'static str,
        groups: Vec<String>,
    },
    /// Typed text that is never shown, such as a PIN. The page clears it with every press.
    Secret {
        name: &'static str,
        label: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        hint: Option<&'static str>,
        /// Digits only, for a PIN.
        digits: bool,
        max: usize,
    },
    /// Typed or pasted text that is shown while it is entered, such as a part of a recovery code.
    Entry {
        name: &'static str,
        label: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        hint: Option<&'static str>,
        max: usize,
    },
    /// A box to tick. A required one has to be ticked before a main button works.
    Check {
        name: &'static str,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<Text>,
        required: bool,
        on: bool,
    },
}

/// A recovery code is a block too, so no log and no failed check may print what a block holds.
impl std::fmt::Debug for Block {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Block(..)")
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Style {
    Main,
    Plain,
    Danger,
}

#[derive(Clone, Debug, Serialize)]
pub struct Button {
    pub action: &'static str,
    pub label: &'static str,
    pub style: Style,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Form {
    pub title: &'static str,
    pub blocks: Vec<Block>,
    /// Why the last press did nothing, in plain words. The page announces it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
    pub buttons: Vec<Button>,
    /// Native work goes on without a press, so the page asks for the form again every second.
    pub waiting: bool,
}

impl Form {
    /// The message that this form is about.
    pub fn review(&self) -> Option<&Review> {
        self.blocks.iter().find_map(|block| match block {
            Block::Review { view } => Some(view.review()),
            _ => None,
        })
    }

    /// Whether nothing is left to do in it but to close it.
    pub fn is_over(&self) -> bool {
        !self.waiting && self.buttons.iter().all(|button| button.action == "close")
    }
}

/// What came with a press: only names that the shown form has, each at most once.
#[derive(Default)]
pub struct Press {
    pub action: String,
    /// The values of [`Block::Secret`] and [`Block::Entry`].
    pub typed: BTreeMap<String, Zeroizing<String>>,
    /// The values of [`Block::Check`].
    pub checks: BTreeMap<String, bool>,
}

/// What follows a press or a refresh.
pub enum Next {
    /// The same panel, drawn again under a new number.
    Again,
    /// Another panel takes its place in the window.
    Open(Box<dyn Panel>),
    Close,
}

pub type Work<'a> = Pin<Box<dyn Future<Output = Next> + Send + 'a>>;

/// One matter in the approval window, from its first form to its end.
pub trait Panel: Send + 'static {
    fn form(&self) -> Form;

    /// One press of a button that the shown form offers and has enabled. The window takes no
    /// second press before this ends. It runs outside the event loop.
    fn press(&mut self, press: Press) -> Work<'_>;

    /// Asked every second while the form is waiting, and after each hub event. `None` changes
    /// nothing.
    fn refresh(&mut self) -> Option<Next> {
        None
    }

    /// The window closed or another matter took it, also when this panel asked for that itself with
    /// [`Next::Open`] or [`Next::Close`]. Nothing may go on in this panel's name. Called once.
    fn closed(&mut self) {}
}
