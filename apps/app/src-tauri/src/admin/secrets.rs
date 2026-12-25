//! What an operation takes besides the PIN: a provider's key. The hub gets it once, before the
//! confirmation, and until then nothing of the operation is signed.

use super::panel::{notice, pin_field};
use crate::approval::{
    admin_confirm::{explain, pin_fits},
    operation::Kind,
    panel::{Block, Press, Tone},
    secret::Secret,
};

const KEY: &str = "key";
/// The device contract's limit for one secret.
const LONGEST: usize = 8192;

/// The hidden fields of `kind`. Once the hub holds the secret, only the PIN is asked for again.
pub(super) fn fields(kind: Kind, held: bool) -> Vec<Block> {
    match kind {
        Kind::ToolSecretSet if held => vec![
            notice(
                Tone::Info,
                "The hub holds the key for this request. Only your PIN is missing.",
            ),
            pin_field(),
        ],
        Kind::ToolSecretSet => vec![
            Block::Secret {
                name: KEY,
                label: "API key",
                hint: Some("Paste it as the provider shows it. It isn't shown here or later."),
                digits: false,
                max: LONGEST,
            },
            pin_field(),
        ],
        _ => vec![pin_field()],
    }
}

/// Takes the secret out of the press, or says what is wrong with it or with the PIN, before
/// anything leaves this computer.
pub(super) fn entered(press: &mut Press, pin: &Secret) -> Result<Secret, String> {
    let secret = Secret::take(press, KEY);
    let faults: Vec<String> = [
        secret.fault("key", LONGEST),
        (!pin_fits(pin.reveal())).then(|| "Your PIN has 6 to 64 digits.".to_owned()),
    ]
    .into_iter()
    .flatten()
    .collect();
    if faults.is_empty() {
        Ok(secret)
    } else {
        Err(format!(
            "{} Nothing was sent. Fill in every field again.",
            faults.join(" ")
        ))
    }
}

/// Why the hub doesn't hold what was entered, when the owner can enter it again.
pub(super) fn not_held(code: &'static str) -> String {
    let sent = if code == "SECRET_REFUSED" {
        ""
    } else {
        " What you entered wasn't sent."
    };
    format!("{}{sent} Fill in every field again.", explain(code))
}

/// What the owner can do when nobody knows whether the hub accepted the confirmation.
pub(super) fn unsure(kind: Kind) -> &'static str {
    match kind {
        Kind::ToolSecretSet => {
            "It isn't certain whether the hub stored the key, and it isn't sent again. Look at this \
             provider in DraftYak's settings before you enter the key once more."
        }
        _ => {
            "It isn't certain whether the hub did this. Look in DraftYak before you ask for it \
             again."
        }
    }
}

#[cfg(test)]
mod tests;
