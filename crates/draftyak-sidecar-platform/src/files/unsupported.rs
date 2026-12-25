use super::{Answer, Dialog, NewFile, Question};
use crate::PlatformError;

pub(super) fn choose(
    _: Dialog,
    _owner: isize,
    _: Question,
    _: Answer,
) -> Result<(), PlatformError> {
    Err(PlatformError::Unavailable)
}

pub(super) fn save(
    _: Dialog,
    _owner: isize,
    _: NewFile,
    _: String,
    _: Answer,
) -> Result<(), PlatformError> {
    Err(PlatformError::Unavailable)
}

pub(super) fn close(_: Dialog) {}
