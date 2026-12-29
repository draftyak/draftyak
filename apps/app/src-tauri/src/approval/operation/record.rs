//! A record while its layout reads it. A member that no layout reads would never be seen, so what is
//! left unread in the end refuses the record.

use std::{cell::RefCell, collections::BTreeSet, ops::Index};

use serde_json::Value;

/// A member inside another one is named with a dot, as in `to.version`.
pub(super) struct Record<'a> {
    value: &'a Value,
    unread: RefCell<BTreeSet<String>>,
}

impl<'a> Record<'a> {
    pub(super) fn new(value: &'a Value) -> Self {
        let mut unread = BTreeSet::new();
        name_all(value, "", &mut unread);
        Self {
            value,
            unread: RefCell::new(unread),
        }
    }

    fn read(&self, member: &str) -> &'a Value {
        self.unread.borrow_mut().remove(member);
        member
            .split('.')
            .fold(self.value, |value, name| &value[name])
    }

    pub(super) fn text(&self, member: &str) -> &'a str {
        self.read(member).as_str().unwrap_or_default()
    }

    /// A list counts as read with everything in it.
    pub(super) fn list(&self, member: &str) -> &'a [Value] {
        self.read(member).as_array().map_or(&[], Vec::as_slice)
    }

    pub(super) fn was_read_in_full(&self) -> bool {
        self.unread.borrow().is_empty()
    }
}

impl Index<&str> for Record<'_> {
    type Output = Value;

    fn index(&self, member: &str) -> &Value {
        self.read(member)
    }
}

fn name_all(value: &Value, path: &str, names: &mut BTreeSet<String>) {
    let Some(members) = value.as_object().filter(|members| !members.is_empty()) else {
        names.insert(path.to_owned());
        return;
    };
    for (member, value) in members {
        let path = if path.is_empty() {
            member.clone()
        } else {
            format!("{path}.{member}")
        };
        name_all(value, &path, names);
    }
}
