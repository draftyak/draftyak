use draftyak_sidecar_platform::PlatformError;
use draftyak_sidecar_platform::power::{KeepAwake, on_resume};

use super::{PowerFailure, PowerLayer};

// Every user of the computer can read both in the system's power tools.
const WHO: &str = "DraftYak";
const WHY: &str = "A scheduled send is due";

pub(crate) struct SystemPower;

fn failure(error: PlatformError) -> PowerFailure {
    match error {
        PlatformError::Refused => PowerFailure::Refused,
        PlatformError::Unavailable => PowerFailure::Unavailable,
    }
}

impl PowerLayer for SystemPower {
    fn hold(&mut self) -> Result<Box<dyn Send>, PowerFailure> {
        match KeepAwake::acquire(WHO, WHY) {
            Ok(held) => Ok(Box::new(held)),
            Err(error) => Err(failure(error)),
        }
    }

    fn listen(&mut self, resumed: Box<dyn Fn() + Send + Sync>) -> Result<(), PowerFailure> {
        on_resume(resumed).map_err(failure)
    }
}
