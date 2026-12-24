//! Windows: the links' key among this user's classes. A new one would hide a key of the same name
//! for the whole computer, so another program's key there counts as well.

use std::io;

use winreg::enums::{KEY_CREATE_SUB_KEY, KEY_QUERY_VALUE, KEY_SET_VALUE};
use winreg::{HKCU, HKLM, RegKey};

use super::{Found, OWNER, Place};

const CLASS: &str = r"Software\Classes\draftyak";
const COMMAND: &str = r"shell\open\command";
/// The value that marks DraftYak's own key.
const OWNER_VALUE: &str = "DraftYak Owner";
const PROTOCOL_VALUE: &str = "URL Protocol";

pub struct ClassKey {
    user: String,
    computer: String,
    command: String,
}

impl ClassKey {
    pub fn new(command: String) -> Self {
        Self::at(CLASS, CLASS, command)
    }

    /// At other places, so the tests stay out of the real one.
    pub(super) fn at(user: &str, computer: &str, command: String) -> Self {
        Self {
            user: user.into(),
            computer: computer.into(),
            command,
        }
    }

    fn look(&self, root: &RegKey, path: &str) -> io::Result<Found> {
        let key = match root.open_subkey_with_flags(path, KEY_QUERY_VALUE) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Found::Nobody),
            key => key?,
        };
        // A value of another kind is as good as none.
        let text = |key: &RegKey, name: &str| key.get_value::<String, _>(name).ok();
        let command = root
            .open_subkey_with_flags(format!(r"{path}\{COMMAND}"), KEY_QUERY_VALUE)
            .ok()
            .and_then(|key| text(&key, ""));
        let same = command.as_ref() == Some(&self.command);
        let marked = text(&key, OWNER_VALUE).is_some_and(|owner| owner == OWNER);
        Ok(if same && marked && text(&key, PROTOCOL_VALUE).is_some() {
            Found::Current
        } else if same || marked {
            Found::Outdated
        } else {
            Found::Foreign
        })
    }
}

impl Place for ClassKey {
    fn found(&self) -> io::Result<Found> {
        let own = self.look(HKCU, &self.user)?;
        if own != Found::Nobody {
            return Ok(own);
        }
        match self.look(HKLM, &self.computer)? {
            Found::Foreign => Ok(Found::Foreign),
            _ => Ok(Found::Nobody),
        }
    }

    /// The mark comes first and the command last, so a write that breaks off is finished at the next
    /// start.
    fn write(&self) -> io::Result<()> {
        let access = KEY_SET_VALUE | KEY_CREATE_SUB_KEY;
        let (key, _) = HKCU.create_subkey_with_flags(&self.user, access)?;
        key.set_value(OWNER_VALUE, &OWNER)?;
        key.set_value("", &"URL:DraftYak pairing")?;
        key.set_value(PROTOCOL_VALUE, &"")?;
        let (command, _) = key.create_subkey_with_flags(COMMAND, access)?;
        command.set_value("", &self.command)
    }

    fn remove(&self) -> io::Result<()> {
        HKCU.delete_subkey_all(&self.user)
    }
}
