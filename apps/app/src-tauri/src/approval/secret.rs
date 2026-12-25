//! A key, a token or a PIN that the owner entered in the approval window, on its way to the hub. It
//! stays in memory that is erased, and nothing prints it or a part of it.

use std::fmt;

use zeroize::Zeroizing;

use super::panel::Press;

/// One hidden value of a press.
pub struct Secret(Zeroizing<String>);

impl Secret {
    /// Takes the value out of `press`, so that nothing else finds it there.
    pub fn take(press: &mut Press, name: &str) -> Self {
        Self(press.typed.remove(name).unwrap_or_default())
    }

    /// The value itself, for a check or for the one request that carries it.
    pub fn reveal(&self) -> &str {
        &self.0
    }

    /// Why this can't be a key or a token, without repeating any of it. The hub takes visible ASCII
    /// without a space, exactly as it was entered.
    pub fn fault(&self, what: &str, max: usize) -> Option<String> {
        let value = self.reveal();
        if value.is_empty() {
            Some(format!("The {what} is missing."))
        } else if value.chars().any(char::is_whitespace) {
            Some(format!("There is a space or a line break in the {what}."))
        } else if !value.bytes().all(|byte| byte.is_ascii_graphic()) {
            Some(format!(
                "There is a character in the {what} that can't be part of it."
            ))
        } else if value.len() > max {
            Some(format!("The {what} is too long."))
        } else {
            None
        }
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(..)")
    }
}

/// The most bytes that `members` can take: six for one character that has to be escaped.
fn room(members: &[(&str, &str)]) -> usize {
    let sizes = members
        .iter()
        .map(|(name, value)| 6 * (name.len() + value.len() + 1));
    2 + sizes.sum::<usize>()
}

/// A JSON object in one piece of memory that is erased. A buffer that has to grow leaves a copy
/// behind, so this one is large enough from the start.
pub fn object(members: &[(&str, &str)]) -> Zeroizing<Vec<u8>> {
    let mut json = Zeroizing::new(Vec::with_capacity(room(members)));
    json.push(b'{');
    for (at, (name, value)) in members.iter().enumerate() {
        if at > 0 {
            json.push(b',');
        }
        quote(&mut json, name);
        json.push(b':');
        quote(&mut json, value);
    }
    json.push(b'}');
    json
}

fn quote(json: &mut Vec<u8>, text: &str) {
    serde_json::to_writer(json, text).expect("memory takes every text");
}

#[cfg(test)]
mod tests;
