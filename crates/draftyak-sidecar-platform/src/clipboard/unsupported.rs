use crate::PlatformError;

pub(super) fn text(_longest: usize) -> Result<Option<String>, PlatformError> {
    Err(PlatformError::Unavailable)
}

pub(super) fn copy(_text: &str) -> Result<(), PlatformError> {
    Err(PlatformError::Unavailable)
}
