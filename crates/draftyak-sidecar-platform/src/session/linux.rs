//! The computer's shutdown.

use crate::{PlatformError, logind};

/// Holds up a shutdown or restart of the computer until this process ends, for at most the time
/// logind allows, and calls `begins` when one starts.
pub fn on_shutdown(
    who: &str,
    why: &str,
    begins: impl Fn() + Send + 'static,
) -> Result<(), PlatformError> {
    logind::follow("PrepareForShutdown", move |shuts_down| {
        if shuts_down {
            begins();
        }
    })?;
    // The process's end closes it.
    std::mem::forget(logind::inhibit("shutdown", who, why, "delay")?);
    Ok(())
}
