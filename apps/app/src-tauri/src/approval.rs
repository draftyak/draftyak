//! What the trusted approval window shows. A fetched item is checked here before any of it is
//! rendered, and the window receives only that rendering.

pub mod desk;
pub mod life;
#[cfg(any(feature = "desktop", test))]
pub mod admin_confirm;
pub mod operation;
pub mod panel;
pub mod render;
pub mod send;
pub mod snapshot;
pub mod time;
