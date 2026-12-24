use super::Resumed;
use crate::PlatformError;

pub(super) struct Hold;

pub(super) fn hold(_who: &str, _why: &str) -> Result<Hold, PlatformError> {
    Err(PlatformError::Unavailable)
}

pub(super) fn on_resume(_resumed: Resumed) -> Result<(), PlatformError> {
    Err(PlatformError::Unavailable)
}
