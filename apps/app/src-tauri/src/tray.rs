//! The tray: whether the hub runs, what waits for approval, the next scheduled send, and the way to
//! open, pause, pair and quit. Closing the main window leaves it and the hub running.

pub mod desk;
pub mod hub;
#[cfg(feature = "desktop")]
pub(crate) mod native;
pub mod resident;
pub mod send;
pub mod view;

use std::sync::Arc;

/// Takes fixed codes only, so nothing private reaches a log.
pub type Log = Arc<dyn Fn(&'static str) + Send + Sync>;

#[cfg(test)]
pub(crate) mod tests;
