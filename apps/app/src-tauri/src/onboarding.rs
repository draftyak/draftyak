//! The first run: where the hub is, the PIN that every send needs, and the recovery code. What is
//! left to do is read from the hub and the credential store each time, so a crash between two steps
//! loses nothing and repeats nothing.

pub mod choice;
#[cfg(any(feature = "desktop", test))]
mod done;
#[cfg(test)]
mod fixture;
#[cfg(any(feature = "desktop", test))]
mod key_store;
#[cfg(any(feature = "desktop", test))]
mod lost_choice;
#[cfg(any(feature = "desktop", test))]
mod lost_code;
#[cfg(feature = "desktop")]
pub mod native;
#[cfg(any(feature = "desktop", test))]
mod new_hub;
#[cfg(any(feature = "desktop", test))]
pub mod recovery;
#[cfg(any(feature = "desktop", test))]
pub mod restore;
#[cfg(any(feature = "desktop", test))]
mod restored;
#[cfg(any(feature = "desktop", test))]
pub mod setup;
#[cfg(any(feature = "desktop", test))]
pub mod steps;

use std::{fs, future::Future, io, path::Path, pin::Pin, sync::Arc, thread, time::Duration};

use crate::shell::Mode;

pub type Work = Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send>>;

/// What the page's first-run commands do, managed as `Arc<dyn FirstRun>`. Errors are fixed codes.
pub trait FirstRun: Send + Sync {
    /// Saves where the hub is and starts it.
    fn select(self: Arc<Self>, mode: Mode) -> Work;
    /// Opens the next unfinished step in the approval window, if there is one.
    fn open_setup(self: Arc<Self>) -> Work;
    /// Opens the approval window to bring a hub back from a backup, if this computer has none.
    fn open_restore(self: Arc<Self>) -> Work;
}

/// Renames a file or a folder. Windows refuses that while another program has it open, such as a
/// virus scanner, so this waits up to a second for the end of that.
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    for _ in 0..20 {
        if fs::rename(from, to).is_ok() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(50));
    }
    fs::rename(from, to)
}

/// Work that can wait for the disk or for the owner to unlock a keychain, away from the async
/// workers.
#[cfg(any(feature = "desktop", test))]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or(Err("WORK_UNAVAILABLE"))
}
