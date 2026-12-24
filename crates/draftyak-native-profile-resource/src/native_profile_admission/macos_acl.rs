//! Access control lists on macOS, read through an open file. Mode bits alone don't show them.

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
compile_error!("Native permission binding supports 64-bit macOS targets only");

use std::ffi::{c_int, c_void};
use std::fs::File;
use std::mem::{size_of, zeroed};
use std::os::fd::AsRawFd;
use std::ptr::{NonNull, addr_of, null_mut};

const LOCAL: u32 = 0x0000_1000;
const IGNORE_OWNERSHIP: u32 = 0x0020_0000;
const RETURNED_ATTRS: u32 = 0x8000_0000;
const COMMON_FSID: u32 = 0x0000_0004;
const VOLUME_INFO: u32 = 0x8000_0000;
const MOUNT_FLAGS: u32 = 0x0000_4000;
const CAPABILITIES: u32 = 0x0002_0000;
const EXTENDED_SECURITY: u32 = 0x0000_0400;
const INTERFACES: usize = 1;
const PROPERTY_OWNER: c_int = 1;
const PROPERTY_GROUP: c_int = 2;
const PROPERTY_UUID: c_int = 3;
const PROPERTY_MODE: c_int = 4;
const PROPERTY_ACL: c_int = 5;
const PROPERTY_GROUP_UUID: c_int = 6;
const DENY: c_int = 2;
const MAX_ENTRIES: c_int = 128;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum MacPermissionError {
    Unavailable,
    PermissionDenied,
    Changed,
    CleanupUncertain,
}

#[repr(C)]
struct Attributes {
    bitmap_count: u16,
    reserved: u16,
    common: u32,
    volume: u32,
    directory: u32,
    file: u32,
    fork: u32,
}

#[repr(C)]
struct VolumeReply {
    length: u32,
    returned: [u32; 5],
    fsid: [i32; 2],
    mount_flags: u32,
    capabilities: [u32; 4],
    valid: [u32; 4],
}

const _: () = assert!(size_of::<Attributes>() == 24);
const _: () = assert!(size_of::<VolumeReply>() == 68);
const _: () = assert!(size_of::<libc::fsid_t>() == 8);

// From <sys/stat.h> and <sys/acl.h>. The enums there are 32 bits wide.
unsafe extern "C" {
    fn filesec_init() -> *mut c_void;
    fn filesec_free(value: *mut c_void);
    fn filesec_query_property(value: *mut c_void, property: c_int, present: *mut c_int) -> c_int;
    fn filesec_get_property(value: *mut c_void, property: c_int, result: *mut c_void) -> c_int;
    #[cfg_attr(target_arch = "x86_64", link_name = "fstatx_np$INODE64")]
    #[cfg_attr(not(target_arch = "x86_64"), link_name = "fstatx_np")]
    fn extended_stat(fd: c_int, stat: *mut libc::stat, security: *mut c_void) -> c_int;
    fn acl_valid(acl: *mut c_void) -> c_int;
    fn acl_get_entry(acl: *mut c_void, index: c_int, entry: *mut *mut c_void) -> c_int;
    fn acl_get_tag_type(entry: *mut c_void, tag: *mut c_int) -> c_int;
    fn acl_free(value: *mut c_void) -> c_int;
}

struct Security(NonNull<c_void>);

impl Security {
    fn new() -> Result<Self, MacPermissionError> {
        // SAFETY: a value that isn't null is a new object that we own.
        NonNull::new(unsafe { filesec_init() })
            .map(Self)
            .ok_or(MacPermissionError::Unavailable)
    }

    fn present(&self, property: c_int) -> Result<bool, MacPermissionError> {
        let mut present = 0;
        // SAFETY: the object is alive and `present` is writable.
        if unsafe { filesec_query_property(self.0.as_ptr(), property, &mut present) } != 0 {
            return Err(MacPermissionError::Unavailable);
        }
        Ok(present != 0)
    }

    unsafe fn scalar<T>(&self, property: c_int, result: &mut T) -> Result<(), MacPermissionError> {
        if !self.present(property)? {
            return Err(MacPermissionError::Unavailable);
        }
        // SAFETY: the caller pairs the property with the type that <sys/stat.h> gives it.
        if unsafe { filesec_get_property(self.0.as_ptr(), property, (result as *mut T).cast()) }
            != 0
        {
            return Err(MacPermissionError::Unavailable);
        }
        Ok(())
    }
}

impl Drop for Security {
    fn drop(&mut self) {
        // SAFETY: this is the only owner.
        unsafe { filesec_free(self.0.as_ptr()) };
    }
}

fn volume(file: &File) -> Result<([i32; 2], u32), MacPermissionError> {
    // SAFETY: all zeroes is a valid statfs, and the call below fills it.
    let mut stat: libc::statfs = unsafe { zeroed() };
    if unsafe { libc::fstatfs(file.as_raw_fd(), &mut stat) } != 0 {
        return Err(MacPermissionError::Unavailable);
    }
    if stat.f_flags & LOCAL == 0 || stat.f_flags & IGNORE_OWNERSHIP != 0 {
        return Err(MacPermissionError::PermissionDenied);
    }
    // SAFETY: fsid_t is two 32-bit integers, which the size check above confirms.
    let fsid = unsafe { addr_of!(stat.f_fsid).cast::<[i32; 2]>().read_unaligned() };
    let end = stat
        .f_mntonname
        .iter()
        .position(|value| *value == 0)
        .ok_or(MacPermissionError::Unavailable)?;
    if end == 0 || stat.f_mntonname[0] != b'/' as libc::c_char {
        return Err(MacPermissionError::Unavailable);
    }
    let mut attributes = Attributes {
        bitmap_count: 5,
        reserved: 0,
        common: RETURNED_ATTRS | COMMON_FSID,
        volume: VOLUME_INFO | MOUNT_FLAGS | CAPABILITIES,
        directory: 0,
        file: 0,
        fork: 0,
    };
    let mut reply: VolumeReply = unsafe { zeroed() };
    // The mount point is a path, so the returned fsid must match the open file's.
    let result = unsafe {
        libc::getattrlist(
            stat.f_mntonname.as_ptr(),
            (&mut attributes as *mut Attributes).cast(),
            (&mut reply as *mut VolumeReply).cast(),
            size_of::<VolumeReply>(),
            0x0000_0001 | 0x0000_0004,
        )
    };
    if result != 0 {
        return Err(MacPermissionError::Unavailable);
    }
    validate_volume_reply(&reply, fsid)?;
    Ok((fsid, stat.f_flags & (LOCAL | IGNORE_OWNERSHIP)))
}

fn validate_volume_reply(reply: &VolumeReply, fsid: [i32; 2]) -> Result<(), MacPermissionError> {
    if reply.length as usize != size_of::<VolumeReply>()
        || reply.returned[0] & (RETURNED_ATTRS | COMMON_FSID) != (RETURNED_ATTRS | COMMON_FSID)
        || reply.returned[1] & (MOUNT_FLAGS | CAPABILITIES) != (MOUNT_FLAGS | CAPABILITIES)
        || reply.returned[2..].iter().any(|bits| *bits != 0)
        || reply.fsid != fsid
        || reply.mount_flags & LOCAL == 0
        || reply.mount_flags & IGNORE_OWNERSHIP != 0
        || reply.valid[INTERFACES] & EXTENDED_SECURITY == 0
        || reply.capabilities[INTERFACES] & EXTENDED_SECURITY == 0
    {
        return Err(MacPermissionError::Unavailable);
    }
    Ok(())
}

fn file_identity(stat: &libc::stat) -> (i32, u64, u32, u32, u16) {
    (
        stat.st_dev,
        stat.st_ino,
        stat.st_uid,
        stat.st_gid,
        stat.st_mode,
    )
}

fn deny_only(acl: NonNull<c_void>) -> Result<(), MacPermissionError> {
    // On a valid list, EINVAL from acl_get_entry means the end and not a bad list.
    if unsafe { acl_valid(acl.as_ptr()) } != 0 {
        return Err(MacPermissionError::Unavailable);
    }
    for index in 0..=MAX_ENTRIES {
        let mut entry = null_mut();
        let status = unsafe { acl_get_entry(acl.as_ptr(), index, &mut entry) };
        if status == -1 {
            let errno = std::io::Error::last_os_error().raw_os_error();
            if errno == Some(libc::EINVAL) && unsafe { acl_valid(acl.as_ptr()) } == 0 {
                return Ok(());
            }
            return Err(MacPermissionError::Unavailable);
        }
        if status != 0 || entry.is_null() || index == MAX_ENTRIES {
            return Err(MacPermissionError::Unavailable);
        }
        let mut tag = 0;
        if unsafe { acl_get_tag_type(entry, &mut tag) } != 0 {
            return Err(MacPermissionError::Unavailable);
        }
        // A denial can't add rights to the checked owner and mode. Everything else refuses.
        if tag != DENY {
            return Err(MacPermissionError::PermissionDenied);
        }
    }
    Err(MacPermissionError::Unavailable)
}

/// Requires a local volume that keeps owners and lists, and no list entry that allows anything.
pub(super) fn verify(file: &File) -> Result<(), MacPermissionError> {
    let before_volume = volume(file)?;
    let security = Security::new()?;
    let mut observed: libc::stat = unsafe { zeroed() };
    if unsafe { extended_stat(file.as_raw_fd(), &mut observed, security.0.as_ptr()) } != 0 {
        return Err(MacPermissionError::Unavailable);
    }
    // fstatx can report success after running out of memory. Only when every other property is
    // there does a missing list mean that there is none.
    let mut owner: libc::uid_t = 0;
    let mut group: libc::gid_t = 0;
    let mut mode: libc::mode_t = 0;
    // SAFETY: these are the types of the three properties in <sys/stat.h>.
    unsafe {
        security.scalar(PROPERTY_OWNER, &mut owner)?;
        security.scalar(PROPERTY_GROUP, &mut group)?;
        security.scalar(PROPERTY_MODE, &mut mode)?;
    }
    if owner != observed.st_uid
        || group != observed.st_gid
        || mode != observed.st_mode
        || !security.present(PROPERTY_UUID)?
        || !security.present(PROPERTY_GROUP_UUID)?
    {
        return Err(MacPermissionError::Unavailable);
    }
    if security.present(PROPERTY_ACL)? {
        let mut pointer: *mut c_void = null_mut();
        if unsafe {
            filesec_get_property(
                security.0.as_ptr(),
                PROPERTY_ACL,
                (&mut pointer as *mut *mut c_void).cast(),
            )
        } != 0
        {
            return Err(MacPermissionError::Unavailable);
        }
        // _FILESEC_REMOVE_ACL is (void *)1 and not an allocation.
        if pointer.addr() == 1 {
            return Err(MacPermissionError::Unavailable);
        }
        let acl = NonNull::new(pointer).ok_or(MacPermissionError::Unavailable)?;
        let permission = deny_only(acl);
        // A failed free is never retried, because the pointer may be in use again.
        if unsafe { acl_free(acl.as_ptr()) } != 0 {
            return Err(MacPermissionError::CleanupUncertain);
        }
        permission?;
    }
    let mut after: libc::stat = unsafe { zeroed() };
    if unsafe { libc::fstat(file.as_raw_fd(), &mut after) } != 0 {
        return Err(MacPermissionError::Unavailable);
    }
    if file_identity(&observed) != file_identity(&after) || volume(file)? != before_volume {
        return Err(MacPermissionError::Changed);
    }
    Ok(())
}

#[cfg(test)]
mod volume_reply_tests {
    use super::*;

    fn record() -> VolumeReply {
        let mut value = VolumeReply {
            length: size_of::<VolumeReply>() as u32,
            returned: [
                RETURNED_ATTRS | COMMON_FSID,
                MOUNT_FLAGS | CAPABILITIES,
                0,
                0,
                0,
            ],
            fsid: [19, 23],
            mount_flags: LOCAL,
            capabilities: [0; 4],
            valid: [0; 4],
        };
        value.capabilities[INTERFACES] = EXTENDED_SECURITY;
        value.valid[INTERFACES] = EXTENDED_SECURITY;
        value
    }

    #[test]
    fn complete_matching_record_is_decodable_data() {
        assert_eq!(validate_volume_reply(&record(), [19, 23]), Ok(()));
    }

    #[test]
    fn missing_or_mismatched_native_attributes_refuse() {
        for mutation in 0..8 {
            let mut value = record();
            match mutation {
                0 => value.length -= 4,
                1 => value.returned[0] &= !RETURNED_ATTRS,
                2 => value.returned[0] &= !COMMON_FSID,
                3 => value.returned[1] &= !MOUNT_FLAGS,
                4 => value.returned[1] &= !CAPABILITIES,
                5 => value.returned[2] = 1,
                6 => value.fsid[0] += 1,
                7 => value.valid[INTERFACES] = 0,
                _ => unreachable!(),
            }
            assert_eq!(
                validate_volume_reply(&value, [19, 23]),
                Err(MacPermissionError::Unavailable)
            );
        }
    }

    #[test]
    fn nonlocal_ignored_ownership_or_absent_security_support_refuses() {
        let mut value = record();
        value.mount_flags &= !LOCAL;
        assert_eq!(
            validate_volume_reply(&value, [19, 23]),
            Err(MacPermissionError::Unavailable)
        );
        let mut value = record();
        value.mount_flags |= IGNORE_OWNERSHIP;
        assert_eq!(
            validate_volume_reply(&value, [19, 23]),
            Err(MacPermissionError::Unavailable)
        );
        let mut value = record();
        value.capabilities[INTERFACES] = 0;
        assert_eq!(
            validate_volume_reply(&value, [19, 23]),
            Err(MacPermissionError::Unavailable)
        );
    }
}
