//! Refuses profile directories inside folders of known sync clients, by name. The hub applies
//! the same rules to its data folder, so a profile that passes here also passes there.
//! This module only compares text; the caller resolves the paths.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PolicyPlatform {
    Posix,
    Windows,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ProfileSyncedPolicyRefusal {
    InvalidPath,
    SyncedPath,
}

pub(crate) struct ProfileSyncedPolicyInput<'a> {
    pub platform: PolicyPlatform,
    pub spelling: &'a str,
    pub canonical: &'a str,
    /// `None` when the home folder is unknown. The refusal then stands.
    pub canonical_home: Option<&'a str>,
}

const MAX_PATH_UTF16: usize = 4_096;

pub(crate) fn is_known_synced_path(value: &str) -> Result<bool, ProfileSyncedPolicyRefusal> {
    bounded_path(value)?;
    let mut components = value
        .split(['/', '\\'])
        .filter(|component| !component.is_empty())
        .peekable();
    while let Some(component) = components.next() {
        if synced_component(component)
            || (component.eq_ignore_ascii_case("library")
                && components.peek().is_some_and(|next| {
                    next.eq_ignore_ascii_case("cloudstorage")
                        || next.eq_ignore_ascii_case("mobile documents")
                }))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A synced name is accepted only as the name of the home folder itself.
pub(crate) fn check_profile_synced_policy(
    input: ProfileSyncedPolicyInput<'_>,
) -> Result<(), ProfileSyncedPolicyRefusal> {
    if input.platform == PolicyPlatform::Windows && !win32_spelling(input.spelling) {
        return Err(ProfileSyncedPolicyRefusal::InvalidPath);
    }
    let canonical = NativePath::parse(input.canonical, input.platform)?;
    if is_known_synced_path(input.canonical)? {
        let Some(home_value) = input.canonical_home else {
            return Err(ProfileSyncedPolicyRefusal::SyncedPath);
        };
        let home = NativePath::parse(home_value, input.platform)?;
        let below = relative(&home, &canonical, input.platform);
        let separator = input.platform.separator();
        if home_value == home.dirname()
            || below.is_empty()
            || below == ".."
            || below.starts_with(&format!("..{separator}"))
            || is_absolute(&below, input.platform)
            || is_known_synced_path(home.dirname())?
            || is_known_synced_path(&below)?
        {
            return Err(ProfileSyncedPolicyRefusal::SyncedPath);
        }
    }
    // Checked last, so that a link into a synced folder is refused as synced.
    if input.canonical != input.spelling {
        return Err(ProfileSyncedPolicyRefusal::InvalidPath);
    }
    Ok(())
}

fn bounded_path(value: &str) -> Result<(), ProfileSyncedPolicyRefusal> {
    let units = value.encode_utf16().take(MAX_PATH_UTF16 + 1).count();
    if units == 0 || units > MAX_PATH_UTF16 {
        Err(ProfileSyncedPolicyRefusal::InvalidPath)
    } else {
        Ok(())
    }
}

fn ascii_prefix<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    value
        .get(..prefix.len())
        .filter(|head| head.eq_ignore_ascii_case(prefix))
        .and_then(|_| value.get(prefix.len()..))
}

fn js_dot(value: &str) -> bool {
    !value
        .chars()
        .any(|character| matches!(character, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

fn js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn synced_component(component: &str) -> bool {
    if [
        "icloud",
        "iclouddrive",
        "nextcloud",
        "syncthing",
        "my drive",
        "shared drives",
    ]
    .iter()
    .any(|name| component.eq_ignore_ascii_case(name))
    {
        return true;
    }
    if let Some(rest) = ascii_prefix(component, "onedrive") {
        return rest.is_empty()
            || rest.strip_prefix(" - ").is_some_and(js_dot)
            || rest.strip_prefix('-').is_some_and(js_dot);
    }
    if let Some(rest) = ascii_prefix(component, "dropbox") {
        if rest.is_empty() {
            return true;
        }
        return rest
            .trim_start_matches(js_whitespace)
            .strip_prefix('(')
            .and_then(|body| body.strip_suffix(')'))
            .is_some_and(|body| !body.contains(')'));
    }
    for name in ["google drive", "googledrive", "box"] {
        if let Some(rest) = ascii_prefix(component, name) {
            return rest.is_empty() || rest.strip_prefix('-').is_some_and(js_dot);
        }
    }
    false
}

// Win32 drops trailing dots and spaces from names, so such a spelling means another folder.
fn win32_spelling(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || bytes[2] != b'\\' {
        return false;
    }
    !bytes.iter().enumerate().any(|(index, byte)| {
        matches!(*byte, b'.' | b' ') && (index + 1 == bytes.len() || bytes[index + 1] == b'\\')
    })
}

impl PolicyPlatform {
    fn separator(self) -> char {
        match self {
            Self::Posix => '/',
            Self::Windows => '\\',
        }
    }
}

struct NativePath<'a> {
    value: &'a str,
    root: &'a str,
    root_end: usize,
    separator: char,
    components: Vec<&'a str>,
}

impl<'a> NativePath<'a> {
    fn parse(value: &'a str, platform: PolicyPlatform) -> Result<Self, ProfileSyncedPolicyRefusal> {
        bounded_path(value)?;
        if value.contains('\0') {
            return Err(ProfileSyncedPolicyRefusal::InvalidPath);
        }
        let root_end = match platform {
            PolicyPlatform::Posix if value.starts_with('/') => 1,
            PolicyPlatform::Windows => {
                windows_root_end(value).ok_or(ProfileSyncedPolicyRefusal::InvalidPath)?
            }
            _ => return Err(ProfileSyncedPolicyRefusal::InvalidPath),
        };
        let separator = platform.separator();
        if platform == PolicyPlatform::Windows && value.contains('/') {
            return Err(ProfileSyncedPolicyRefusal::InvalidPath);
        }
        let tail = &value[root_end..];
        let components: Vec<_> = if tail.is_empty() {
            Vec::new()
        } else {
            tail.split(separator).collect()
        };
        if components
            .iter()
            .any(|component| component.is_empty() || matches!(*component, "." | ".."))
        {
            return Err(ProfileSyncedPolicyRefusal::InvalidPath);
        }
        Ok(Self {
            value,
            root: &value[..root_end],
            root_end,
            separator,
            components,
        })
    }

    fn dirname(&self) -> &str {
        if self.components.is_empty() {
            return self.value;
        }
        let end = self.value.rfind(self.separator).unwrap_or(self.root_end);
        &self.value[..end.max(self.root_end)]
    }
}

fn windows_root_end(value: &str) -> Option<usize> {
    let bytes = value.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
        return Some(3);
    }
    let rest = value.strip_prefix("\\\\")?;
    let server_end = rest.find('\\')?;
    if server_end == 0 {
        return None;
    }
    let share_start = 2 + server_end + 1;
    let share = value.get(share_start..)?;
    let share_end = share.find('\\').unwrap_or(share.len());
    if share_end == 0 {
        return None;
    }
    let end = share_start + share_end;
    Some(if end < value.len() { end + 1 } else { end })
}

fn relative(home: &NativePath<'_>, target: &NativePath<'_>, platform: PolicyPlatform) -> String {
    let equal = |left: &str, right: &str| match platform {
        PolicyPlatform::Posix => left == right,
        PolicyPlatform::Windows => left.to_lowercase() == right.to_lowercase(),
    };
    if !equal(
        home.root.trim_end_matches(platform.separator()),
        target.root.trim_end_matches(platform.separator()),
    ) {
        if platform == PolicyPlatform::Windows
            && let (Some((home_server, _)), Some((target_server, target_share))) =
                (unc_root_parts(home.root), unc_root_parts(target.root))
            && equal(home_server, target_server)
        {
            let mut components = vec![".."; home.components.len() + 1];
            components.push(target_share);
            components.extend_from_slice(&target.components);
            return components.join("\\");
        }
        return target.value.to_owned();
    }
    let common = home
        .components
        .iter()
        .zip(&target.components)
        .take_while(|(left, right)| equal(left, right))
        .count();
    let mut components = vec![".."; home.components.len() - common];
    components.extend_from_slice(&target.components[common..]);
    components.join(&platform.separator().to_string())
}

fn unc_root_parts(value: &str) -> Option<(&str, &str)> {
    value
        .strip_prefix("\\\\")?
        .trim_end_matches('\\')
        .split_once('\\')
}

fn is_absolute(value: &str, platform: PolicyPlatform) -> bool {
    match platform {
        PolicyPlatform::Posix => value.starts_with('/'),
        PolicyPlatform::Windows => {
            value.starts_with(['/', '\\']) || windows_root_end(value).is_some()
        }
    }
}

#[cfg(test)]
mod tests;
