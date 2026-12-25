//! What an operation takes besides the PIN: a provider's key or a new PIN. The hub gets it once,
//! before the confirmation, and until then nothing of the operation is signed.

use super::panel::{PIN, notice, pin_field};
use crate::approval::{
    admin_confirm::{explain, pin_fits},
    operation::Kind,
    panel::{Block, Press, Tone},
    secret::Secret,
};

const KEY: &str = "key";
const NEW_PIN: &str = "new-pin";
const NEW_PIN_AGAIN: &str = "new-pin-again";
/// The device contract's limit for one secret.
const LONGEST: usize = 8192;

fn digits(name: &'static str, label: &'static str, hint: Option<&'static str>) -> Block {
    Block::Secret {
        name,
        label,
        hint,
        digits: true,
        max: 64,
    }
}

fn current_pin() -> Block {
    digits(
        PIN,
        "Current PIN",
        Some("The PIN that you approve messages with"),
    )
}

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
        Kind::PinChange if held => vec![
            notice(
                Tone::Info,
                "The hub holds the new PIN for this request. Only your current PIN is missing.",
            ),
            current_pin(),
        ],
        Kind::PinChange => vec![
            current_pin(),
            digits(NEW_PIN, "New PIN", Some("6 to 64 digits")),
            digits(NEW_PIN_AGAIN, "New PIN again", None),
        ],
        _ => vec![pin_field()],
    }
}

/// What is wrong with a new PIN. The hub would take the current one again, which changes nothing.
fn new_pin_fault(new: &Secret, again: &Secret, current: &Secret) -> Option<String> {
    let fault = if !pin_fits(new.reveal()) {
        "The new PIN needs 6 to 64 digits."
    } else if new.reveal() != again.reveal() {
        "The new PIN isn't the same both times."
    } else if new.reveal() == current.reveal() {
        "The new PIN is the one that you have now."
    } else {
        return None;
    };
    Some(fault.to_owned())
}

/// Takes the secret of `kind` out of the press, or says what is wrong with it or with the PIN,
/// before anything leaves this computer.
pub(super) fn entered(kind: Kind, press: &mut Press, pin: &Secret) -> Result<Secret, String> {
    let (secret, fault) = if kind == Kind::PinChange {
        let new = Secret::take(press, NEW_PIN);
        let fault = new_pin_fault(&new, &Secret::take(press, NEW_PIN_AGAIN), pin);
        (new, fault)
    } else {
        let key = Secret::take(press, KEY);
        let fault = key.fault("key", LONGEST);
        (key, fault)
    };
    let faults: Vec<String> = [
        fault,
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
        Kind::PinChange => {
            "It isn't certain which PIN counts now. Try the new one the next time that you approve \
             something. If it isn't right, the old one still counts."
        }
        _ => {
            "It isn't certain whether the hub did this. Look in DraftYak before you ask for it \
             again."
        }
    }
}

#[cfg(test)]
pub(super) mod tests;
