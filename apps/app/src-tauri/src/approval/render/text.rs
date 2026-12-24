//! Untrusted text as data. A character that shows nothing, or changes how its neighbours show,
//! becomes a visible mark, and nothing is dropped: the runs always spell the source.

use serde::{Serialize, Serializer, ser::SerializeMap};

/// More line breaks than this in a row, with nothing between them, are counted rather than shown,
/// so an empty stretch can't push the rest of a message out of sight.
const MAX_LINE_BREAKS: usize = 8;
/// The same for the spaces in one line, as in `invoice.pdf`, a long gap and `.exe`.
const MAX_SPACES: usize = 4;
/// The same for tabs, no-break spaces and wide spaces in one line of a message. Unlike ordinary
/// spaces, which end with their line, many of them fill the lines below it.
const MAX_WIDE_SPACES: usize = 40;

#[derive(Clone, Debug, Eq, PartialEq)]
enum Run {
    Plain(String),
    Marked(char, usize),
    Empty(String),
    Spaces(String),
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(transparent)]
pub struct Text(Vec<Run>);

impl Serialize for Run {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Plain(text) => serializer.serialize_str(text),
            Self::Marked(ch, times) => {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry("mark", &code_point(*ch))?;
                map.serialize_entry("times", times)?;
                map.end()
            }
            Self::Empty(text) => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("emptyLines", &(line_breaks(text) - 1))?;
                map.end()
            }
            Self::Spaces(text) => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("spaces", &text.chars().count())?;
                map.end()
            }
        }
    }
}

pub fn code_point(ch: char) -> String {
    format!("U+{:04X}", u32::from(ch))
}

fn line_breaks(text: &str) -> usize {
    text.matches('\n').count()
}

fn wide_spaces(text: &str) -> usize {
    text.chars().filter(|ch| !matches!(ch, ' ' | '\n')).count()
}

/// Controls, format characters, default-ignorable code points, line and paragraph separators,
/// blank symbols, private use and noncharacters.
pub fn hidden(ch: char) -> bool {
    let point = u32::from(ch);
    matches!(
        point,
        0x00..=0x1f
            | 0x7f..=0x9f
            | 0xad
            | 0x34f
            | 0x600..=0x605
            | 0x61c
            | 0x6dd
            | 0x70f
            | 0x890..=0x891
            | 0x8e2
            | 0x115f..=0x1160
            | 0x17b4..=0x17b5
            | 0x180b..=0x180f
            | 0x200b..=0x200f
            | 0x2028..=0x202e
            | 0x2060..=0x206f
            | 0x2800
            | 0x3164
            | 0xe000..=0xf8ff
            | 0xfdd0..=0xfdef
            | 0xfe00..=0xfe0f
            | 0xfeff
            | 0xffa0
            | 0xfff0..=0xfffb
            | 0x110bd
            | 0x110cd
            | 0x13430..=0x1343f
            | 0x1bca0..=0x1bca3
            | 0x1d159
            | 0x1d173..=0x1d17a
            | 0xe0000..=0xe0fff
            | 0xf0000..=0x10ffff
    ) || point & 0xfffe == 0xfffe
}

fn hidden_in_body(ch: char) -> bool {
    hidden(ch) && !matches!(ch, '\n' | '\t')
}

fn hidden_in_line(ch: char) -> bool {
    hidden(ch) || (ch != ' ' && ch.is_whitespace())
}

impl Text {
    /// Message text. Line breaks, tabs and ordinary spacing stay as they are.
    pub fn body(source: &str) -> Self {
        Self::runs(source, hidden_in_body, true)
    }

    /// A name, address or detail: one line, in which only an ordinary space is a space.
    pub fn line(source: &str) -> Self {
        Self::runs(source, hidden_in_line, false)
    }

    /// The exact text these runs show.
    pub fn source(&self) -> String {
        let mut source = String::new();
        for run in &self.0 {
            match run {
                Run::Plain(text) | Run::Empty(text) | Run::Spaces(text) => source.push_str(text),
                Run::Marked(ch, times) => source.extend(std::iter::repeat_n(*ch, *times)),
            }
        }
        source
    }

    fn runs(source: &str, marked: fn(char) -> bool, multiline: bool) -> Self {
        let mut runs = Vec::new();
        let mut rest = source;
        while let Some(first) = rest.chars().next() {
            let blank = |ch: char| ch.is_whitespace() && !marked(ch);
            let end = |stop: &dyn Fn(char) -> bool| rest.find(stop).unwrap_or(rest.len());
            let taken = if marked(first) {
                let length = end(&|ch| ch != first);
                runs.push(Run::Marked(first, length / first.len_utf8()));
                length
            } else {
                let length = if blank(first) {
                    let stretch = end(&|ch| !blank(ch));
                    match rest[..stretch].find('\n') {
                        // A short stretch goes line by line, each with its own spacing.
                        Some(line) if line_breaks(&rest[..stretch]) <= MAX_LINE_BREAKS => {
                            line.max(1)
                        }
                        _ => stretch,
                    }
                } else {
                    end(&|ch| marked(ch) || blank(ch))
                };
                let text = &rest[..length];
                if multiline && line_breaks(text) > MAX_LINE_BREAKS {
                    runs.push(Run::Empty(text.to_owned()));
                } else if multiline && blank(first) && wide_spaces(text) > MAX_WIDE_SPACES {
                    runs.push(Run::Spaces(text.to_owned()));
                } else if !multiline && blank(first) && length > MAX_SPACES {
                    runs.push(Run::Marked(first, length));
                } else if let Some(Run::Plain(plain)) = runs.last_mut() {
                    plain.push_str(text);
                } else {
                    runs.push(Run::Plain(text.to_owned()));
                }
                length
            };
            rest = &rest[taken..];
        }
        Self(runs)
    }
}
