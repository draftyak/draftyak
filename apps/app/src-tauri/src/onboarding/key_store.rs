//! Help for a computer whose credential store doesn't answer. There is no other place for the keys.

use std::sync::Arc;

use super::{blocking, recovery::RecoveryKeeper};
use crate::approval::panel::{Block, Button, Form, Next, Panel, Press, Style, Work};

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
                "DraftYak keeps the keys to your mail in your desktop's password store, the Secret Service, and none answers. There is no other place for them, so DraftYak hasn't set up anything.",
                "GNOME, as on Ubuntu: install the package gnome-keyring, sign out and sign in again. If a window asks you to unlock the keyring, type your sign-in password.",
                "KDE: install KWallet if it's missing, turn it on in the system settings under KDE Wallet, and unlock it.",
            ],
            Self::Mac => &[
                "DraftYak keeps the keys to your mail in your login keychain, and it doesn't answer. There is no other place for them, so DraftYak hasn't set up anything.",
                "Open Keychain Access and unlock the login keychain. If macOS asks whether DraftYak may use it, allow it.",
            ],
            Self::Windows => &[
                "DraftYak keeps the keys to your mail in Windows Credential Manager, and it doesn't answer. There is no other place for them, so DraftYak hasn't set up anything.",
                "Open Credential Manager in the Control Panel. If it doesn't open either, restart this computer.",
            ],
        }
    }
}

pub(super) struct KeyStorePanel {
    system: System,
    recovery: Arc<RecoveryKeeper>,
    restart: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    problem: Option<String>,
}

impl KeyStorePanel {
    pub fn new(
        recovery: Arc<RecoveryKeeper>,
        restart: Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>,
    ) -> Self {
        Self {
            system: THIS,
            recovery,
            restart,
            problem: None,
        }
    }
}

impl Panel for KeyStorePanel {
    fn form(&self) -> Form {
        let help = self.system.help().iter();
        Form {
            title: "Your password store doesn't answer",
            blocks: help
                .map(|text| Block::Text {
                    text: (*text).into(),
                })
                .collect(),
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
            let recovery = self.recovery.clone();
            let answered = blocking(move || recovery.reachable()).await;
            match answered.and_then(|()| (self.restart)()) {
                Ok(()) => Next::Close,
                Err("STORE_UNAVAILABLE") => {
                    self.problem = Some("It still doesn't answer.".into());
                    Next::Again
                }
                Err(code) => {
                    self.problem = Some(format!(
                        "It answers, but the hub couldn't be started ({code}). Quit DraftYak and open it again."
                    ));
                    Next::Again
                }
            }
        })
    }
}

#[cfg(test)]
mod tests;
