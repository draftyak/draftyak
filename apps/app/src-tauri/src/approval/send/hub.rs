//! What approving a send needs from the connection to the paired hub.

use std::{pin::Pin, sync::Arc};

use draftyak_protocol::statements::send::SendStatement;
use zeroize::Zeroizing;

/// The hub's fixed code or this app's own, and whether the hub may have acted all the same.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Failure {
    pub code: &'static str,
    pub may_have_applied: bool,
}

pub type Answer<'a, T> = Pin<Box<dyn Future<Output = Result<T, Failure>> + Send + 'a>>;

/// Whom a statement has to name.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Parties {
    /// The pinned key's hash, in lower-case hex.
    pub hub: String,
    pub device: String,
    pub epoch: u64,
}

/// The exact bytes that were signed.
pub struct Signed {
    pub statement: Vec<u8>,
    pub signature: [u8; 64],
}

pub trait SendHub: Send + Sync + 'static {
    /// The pinned hub and this device, once the hub has said which epoch it is in.
    fn parties(&self) -> Answer<'_, Parties>;

    /// One request on a route of the device catalogue. It is sent once.
    fn ask<'a>(
        &'a self,
        route: &'static str,
        id: Option<&'a str>,
        body: Option<Zeroizing<Vec<u8>>>,
    ) -> Answer<'a, Vec<u8>>;

    /// Signs with this device's approval key, and only for the pinned hub.
    fn sign(&self, statement: SendStatement) -> Result<Signed, Failure>;

    fn follow(&self, outbox: &str) -> Box<dyn Changes>;
}

/// Tells when an item may have changed.
pub trait Changes: Send {
    /// Completes with every event about the item, and whenever events begin or end: what happened
    /// while nothing was heard has to be read once more.
    fn next(&mut self) -> Pin<Box<dyn Future<Output = ()> + Send + '_>>;
}

type Find = Box<dyn Fn() -> Option<Arc<dyn SendHub>> + Send + Sync>;

/// Where the approval window finds the current connection, if there is one. App state.
pub struct SendSource(Find);

impl SendSource {
    pub fn new(find: impl Fn() -> Option<Arc<dyn SendHub>> + Send + Sync + 'static) -> Self {
        Self(Box::new(find))
    }

    pub fn hub(&self) -> Option<Arc<dyn SendHub>> {
        (self.0)()
    }
}
