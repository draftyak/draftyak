use std::path::Path;

const DEFAULT_IDENTIFIER: &str = "com.draftyak.client";
const DEFAULT_DIRECTORY: &str = "draftyak";
const MAX_PROFILE_NAME_BYTES: usize = 32;

fn lower_alphanumeric(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit()
}

/// Whether the directory's name and the application identifier belong to the same profile.
pub(crate) fn matches_profile_directory(directory: &Path, application_identifier: &str) -> bool {
    if !directory.is_absolute() {
        return false;
    }
    let Some(leaf) = directory.file_name().and_then(|part| part.to_str()) else {
        return false;
    };
    if application_identifier == DEFAULT_IDENTIFIER {
        return leaf == DEFAULT_DIRECTORY;
    }
    let Some(name) = application_identifier
        .strip_prefix(DEFAULT_IDENTIFIER)
        .and_then(|suffix| suffix.strip_prefix('.'))
    else {
        return false;
    };
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_PROFILE_NAME_BYTES
        && lower_alphanumeric(bytes[0])
        && lower_alphanumeric(bytes[bytes.len() - 1])
        && bytes
            .iter()
            .all(|byte| lower_alphanumeric(*byte) || *byte == b'-')
        && leaf.strip_prefix("draftyak-") == Some(name)
}

#[cfg(test)]
mod tests;
