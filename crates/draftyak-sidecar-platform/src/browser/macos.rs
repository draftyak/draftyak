use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSString, NSURL};

use super::OpenError;

/// Safari is a part of the system, so there always is a browser.
pub(super) fn open(address: &str) -> Result<(), OpenError> {
    let url = NSURL::URLWithString(&NSString::from_str(address)).ok_or(OpenError::Failed)?;
    if NSWorkspace::sharedWorkspace().openURL(&url) {
        Ok(())
    } else {
        Err(OpenError::Failed)
    }
}
