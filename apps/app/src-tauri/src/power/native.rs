use draftyak_sidecar_platform::PlatformError;
use draftyak_sidecar_platform::power::{KeepAwake, on_resume};

use super::{KeptAwake, PowerFailure, PowerLayer};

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
    fn hold(&mut self) -> Result<KeptAwake, PowerFailure> {
        let held = KeepAwake::acquire(WHO, WHY).map_err(failure)?;
        Ok(KeptAwake {
            confirmed: held.is_confirmed(),
            guard: Box::new(held),
        })
    }

    fn listen(&mut self, resumed: Box<dyn Fn() + Send + Sync>) -> Result<(), PowerFailure> {
        on_resume(resumed).map_err(failure)
    }
}
