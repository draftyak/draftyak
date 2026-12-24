//! Windows: a value under this user's Run key. Task Manager and Settings note a switched-off entry
//! beside it, under StartupApproved, in a value of the same name whose first byte is odd.

use std::io;

use winreg::enums::{KEY_QUERY_VALUE, KEY_SET_VALUE, REG_SZ};
use winreg::types::FromRegValue;
use winreg::{HKCU, RegKey, RegValue};

use super::{Entry, Registrar, missing_is_done, unavailable};

const CURRENT_VERSION: &str = r"Software\Microsoft\Windows\CurrentVersion";

pub struct RunValue {
    run: String,
    approved: String,
    name: String,
    command: String,
}

impl RunValue {
    pub fn new(name: String, command: String) -> Self {
        Self::under(CURRENT_VERSION, name, command)
    }

    /// Below another key of this user, so the tests stay out of the real one.
    pub(super) fn under(root: &str, name: String, command: String) -> Self {
        Self {
            run: format!(r"{root}\Run"),
            approved: format!(r"{root}\Explorer\StartupApproved\Run"),
            name,
            command,
        }
    }

    fn value(&self, key: &str) -> Result<Option<RegValue<'static>>, &'static str> {
        let value = HKCU
            .open_subkey_with_flags(key, KEY_QUERY_VALUE)
            .and_then(|key| key.get_raw_value(&self.name));
        match value {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            value => value.map(Some).map_err(unavailable),
        }
    }

    fn forget(&self, key: &str) -> Result<(), &'static str> {
        missing_is_done(
            HKCU.open_subkey_with_flags(key, KEY_SET_VALUE)
                .and_then(|key: RegKey| key.delete_value(&self.name)),
        )
    }
}

impl Registrar for RunValue {
    fn entry(&self) -> Result<Entry, &'static str> {
        let Some(value) = self.value(&self.run)? else {
            return Ok(Entry::Missing);
        };
        let approved = self.value(&self.approved)?;
        if approved.is_some_and(|noted| noted.bytes.first().is_some_and(|state| state % 2 == 1)) {
            return Ok(Entry::Off);
        }
        let current = value.vtype == REG_SZ
            && String::from_reg_value(&value).is_ok_and(|command| command == self.command);
        Ok(if current { Entry::On } else { Entry::Outdated })
    }

    fn write(&self) -> Result<(), &'static str> {
        HKCU.create_subkey_with_flags(&self.run, KEY_SET_VALUE)
            .and_then(|(run, _)| run.set_value(&self.name, &self.command))
            .map_err(unavailable)
    }

    fn allow(&self) -> Result<(), &'static str> {
        self.forget(&self.approved)
    }

    fn remove(&self) -> Result<(), &'static str> {
        self.forget(&self.run)?;
        self.forget(&self.approved)
    }
}
