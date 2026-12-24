use super::OpenError;
use super::program::{Ran, run};

/// Launch Services finds the browser. Safari is a part of the system, so there always is one.
pub(super) fn open(address: &str) -> Result<(), OpenError> {
    match run("/usr/bin/open", address) {
        Ok(Ran::Ended(Some(0)) | Ran::StillRunning) => Ok(()),
        _ => Err(OpenError::Failed),
    }
}
