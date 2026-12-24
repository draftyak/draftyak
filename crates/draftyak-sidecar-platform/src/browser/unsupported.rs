use super::OpenError;

pub(super) fn open(_address: &str) -> Result<(), OpenError> {
    Err(OpenError::Failed)
}
