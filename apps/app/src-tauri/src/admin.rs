//! Operations that the owner confirms with the PIN in the approval window. A caller names a kind
//! and IDs; everything that is shown comes from the paired hub.

#[cfg(any(feature = "desktop", test))]
pub mod panel;
