//! The digits that the owner found different. The hub keeps such a device waiting for some minutes
//! and has no route that drops it, so the app doesn't show the same digits a second time. A device
//! that pairs again keeps its ID and gets new digits, which are compared as usual.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Pairs of a device ID and its digits. All clones are the same memory.
#[derive(Clone, Default)]
pub struct Differing(Arc<Mutex<Vec<[String; 2]>>>);

impl Differing {
    fn all(&self) -> MutexGuard<'_, Vec<[String; 2]>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn add(&self, comparison: [&str; 2]) {
        self.all().push(comparison.map(str::to_owned));
    }

    pub fn holds(&self, comparison: [&str; 2]) -> bool {
        self.all().iter().any(|held| *held == comparison)
    }
}
