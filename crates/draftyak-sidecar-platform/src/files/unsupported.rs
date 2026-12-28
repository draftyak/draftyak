use super::{Answer, Question};
use crate::PlatformError;

pub(super) fn choose(_owner: isize, _: Question, _: Answer) -> Result<(), PlatformError> {
    Err(PlatformError::Unavailable)
}

pub(super) fn close() {}
