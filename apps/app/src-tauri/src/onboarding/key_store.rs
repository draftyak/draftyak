//! Help for a computer whose credential store doesn't answer, is locked or has no place for a key
//! yet. There is no other place for the keys.

use std::sync::Arc;

use crate::approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Work};

pub(super) const TITLE: &str = "DraftYak can't use your password store";
const AGAIN: &str = "again";
const LATER: &str = "later";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum System {
    Linux,
    Mac,
    Windows,
}

const THIS: System = if cfg!(windows) {
    System::Windows
} else if cfg!(target_os = "macos") {
    System::Mac
} else {
    System::Linux
};

impl System {
    fn help(self) -> &'static [&'static str] {
        match self {
            Self::Linux => &[
                "DraftYak keeps the keys to your mail in your desktop's password store, the Secret Service. It doesn't answer, it is locked, or it has no keyring yet. There is no other place for the keys.",
                "GNOME, as on Ubuntu: install the package gnome-keyring if it's missing. Then sign out and sign in again with your password. That unlocks the keyring, and makes one if there is none yet. If a window asks you to unlock it, type your sign-in password.",
                "KDE: install KWallet if it's missing, turn it on in the system settings under KDE Wallet, and unlock it.",
            ],
            Self::Mac => &[
                "DraftYak keeps the keys to your mail in your login keychain. The keychain is locked, or macOS didn't let DraftYak use it. There is no other place for the keys.",
                "Open Keychain Access and unlock the login keychain. If macOS asks whether DraftYak may use it, allow it.",
            ],
            Self::Windows => &[
                "DraftYak keeps the keys to your mail in Windows Credential Manager, which doesn't give out or take a key now. There is no other place for the keys.",
                "Open Credential Manager in the Control Panel. If it doesn't open either, restart this computer.",
            ],
        }
    }
}

/// What helps on this computer.
pub(super) fn help() -> Vec<Block> {
    blocks(THIS)
}

fn blocks(system: System) -> Vec<Block> {
    let help = system.help().iter();
    help.map(|text| Block::Text {
        text: (*text).into(),
    })
    .collect()
}

pub(super) struct KeyStorePanel {
    system: System,
    /// Starts again what failed. The window comes back if that fails too.
    again: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    problem: Option<String>,
}

impl KeyStorePanel {
    /// `tried` says that the owner just tried again.
    pub fn new(
        again: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
        tried: bool,
    ) -> Self {
        Self {
            system: THIS,
            again,
            problem: tried.then(|| "It still doesn't work.".into()),
        }
    }
}

impl Panel for KeyStorePanel {
    fn form(&self) -> Form {
        Form {
            title: TITLE,
            blocks: blocks(self.system),
            problem: self.problem.clone(),
            buttons: vec![
                Button {
                    action: AGAIN,
                    label: "Try again",
                    style: Style::Main,
                    enabled: true,
                },
                Button {
                    action: LATER,
                    label: "Close",
                    style: Style::Plain,
                    enabled: true,
                },
            ],
            waiting: false,
        }
    }

    fn press(&mut self, press: Press) -> Work<'_> {
        Box::pin(async move {
            self.problem = None;
            match press.action.as_str() {
                LATER => return Next::Close,
                AGAIN => {}
                _ => return Next::Again,
            }
            match (self.again)() {
                Ok(()) => Next::Close,
                Err(code) => {
                    self.problem = Some(format!(
                        "DraftYak couldn't try again ({code}). Quit it and open it again."
                    ));
                    Next::Again
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
