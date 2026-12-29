//! The desktop app's native resources: the profile directory that one app process owns at a time,
//! the channel to that process for further starts, and child processes that can't outlive the app.

#![deny(unsafe_code, unsafe_op_in_unsafe_fn)]
#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

mod contained_child;
mod hub_lock;
mod instance_channel;
mod native_profile_admission;
mod profile_base;
mod profile_directory;
mod profile_synced_policy;

pub use contained_child::{ContainedChild, ContainedCommand};
pub use hub_lock::hub_is_gone;
pub use instance_channel::{InstanceAddress, InstanceListener, MAX_INSTANCE_MESSAGE_BYTES};
pub use native_profile_admission::{
    NativeProfileAcquireFailure, NativeProfileOwner, NativeProfileResourceError,
};
pub use profile_base::profile_base;
