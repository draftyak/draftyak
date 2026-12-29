#[cfg(any(windows, test))]
use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CanonicalHomeError {
    CloseUncertain,
}

#[cfg(any(windows, test))]
struct LookupCloseFailure<T> {
    _tokens: ManuallyDrop<Vec<T>>,
}

#[cfg(any(windows, test))]
impl<T> LookupCloseFailure<T> {
    fn dispose(&mut self) -> Result<(), CanonicalHomeError> {
        Err(CanonicalHomeError::CloseUncertain)
    }
}

#[cfg(any(windows, test))]
fn close_lookup_tokens<T>(
    tokens: Vec<T>,
    mut close: impl FnMut(&T) -> bool,
) -> Result<(), LookupCloseFailure<T>> {
    let mut uncertain = Vec::new();
    for token in tokens {
        if !close(&token) {
            uncertain.push(token);
        }
    }
    if uncertain.is_empty() {
        Ok(())
    } else {
        Err(LookupCloseFailure {
            _tokens: ManuallyDrop::new(uncertain),
        })
    }
}

enum UserBinding {
    #[cfg(any(unix, test))]
    Unix(u32),
    #[cfg(any(windows, test))]
    Windows(Vec<u8>),
}

/// The home folder of one user, resolved to its canonical path.
pub(crate) struct CanonicalHome {
    value: String,
    binding: UserBinding,
}

impl CanonicalHome {
    #[cfg(test)]
    pub(crate) fn as_str(&self) -> &str {
        &self.value
    }

    #[cfg(any(unix, test))]
    pub(crate) fn for_unix_user(&self, captured_uid: u32) -> Option<&str> {
        match &self.binding {
            UserBinding::Unix(uid) if *uid == captured_uid => Some(&self.value),
            _ => None,
        }
    }

    #[cfg(any(windows, test))]
    pub(crate) fn for_windows_user(&self, captured_sid: &[u8]) -> Option<&str> {
        match &self.binding {
            UserBinding::Windows(sid) if sid.as_slice() == captured_sid => Some(&self.value),
            _ => None,
        }
    }
}

const MAX_PATH_UTF16_UNITS: usize = 4_096;

trait Backend {
    type User: Eq;
    type Failure;

    fn user_binding(user: &Self::User) -> UserBinding;
    fn current_user(&mut self) -> Option<Self::User>;
    fn home_for_user(&mut self, user: &Self::User) -> Option<PathBuf>;
    fn canonical_directory(&mut self, original: &Self::User, path: &Path) -> Option<PathBuf>;
    fn finish(&mut self) -> Result<(), Self::Failure>;
}

fn original_user_matches<U: Eq>(original: &U, before: &U, after: &U) -> bool {
    before == original && after == original
}

fn observed_path(path: &Path) -> Option<&str> {
    if !path.is_absolute() {
        return None;
    }
    let value = path.to_str()?;
    let units = value.encode_utf16().take(MAX_PATH_UTF16_UNITS + 1).count();
    if units == 0 || units > MAX_PATH_UTF16_UNITS || value.contains('\0') {
        return None;
    }
    Some(value)
}

fn observe_candidate<B: Backend>(backend: &mut B) -> Option<CanonicalHome> {
    let original_user = backend.current_user()?;
    let binding = B::user_binding(&original_user);
    let home = backend.home_for_user(&original_user)?;
    observed_path(&home)?;
    let canonical = backend.canonical_directory(&original_user, &home)?;
    let value = observed_path(&canonical)?.to_owned();
    if backend.current_user()? != original_user {
        return None;
    }
    Some(CanonicalHome { value, binding })
}

fn observe_with<B: Backend>(backend: &mut B) -> Result<Option<CanonicalHome>, B::Failure> {
    let candidate = observe_candidate(backend);
    backend.finish()?;
    Ok(candidate)
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
pub(crate) fn current_canonical_home() -> Result<Option<CanonicalHome>, CanonicalHomeFailure> {
    let Some(mut backend) = platform_backend() else {
        return Ok(None);
    };
    observe_with(&mut backend)
}

#[cfg(windows)]
pub(crate) use windows_home::{CanonicalHomeFailure, local_app_data};

/// The lookup opens nothing here that would have to be closed.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) type CanonicalHomeFailure = std::convert::Infallible;

#[cfg(test)]
mod tests;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[derive(Eq, PartialEq)]
struct UnixUser(libc::uid_t);

#[cfg(any(target_os = "linux", target_os = "macos"))]
struct UnixBackend;

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn platform_backend() -> Option<UnixBackend> {
    Some(UnixBackend)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
impl Backend for UnixBackend {
    type User = UnixUser;
    type Failure = CanonicalHomeFailure;

    fn user_binding(user: &Self::User) -> UserBinding {
        UserBinding::Unix(user.0)
    }

    fn current_user(&mut self) -> Option<Self::User> {
        // SAFETY: libc declares geteuid with no pointer arguments.
        Some(UnixUser(unsafe { libc::geteuid() }))
    }

    fn home_for_user(&mut self, user: &Self::User) -> Option<std::path::PathBuf> {
        const INITIAL_BUFFER_BYTES: usize = 1_024;
        const MAX_BUFFER_BYTES: usize = 1_048_576;
        let mut length = INITIAL_BUFFER_BYTES;
        loop {
            if unsafe { libc::geteuid() } != user.0 {
                return None;
            }
            let mut buffer = Vec::<u8>::new();
            buffer.try_reserve_exact(length).ok()?;
            buffer.resize(length, 0);
            let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
            let mut result: *mut libc::passwd = std::ptr::null_mut();
            // SAFETY: the record, result slot and length-byte buffer are writable for this call.
            let status = unsafe {
                libc::getpwuid_r(
                    user.0,
                    record.as_mut_ptr(),
                    buffer.as_mut_ptr().cast::<libc::c_char>(),
                    buffer.len(),
                    &mut result,
                )
            };
            if unsafe { libc::geteuid() } != user.0 {
                return None;
            }
            if status == libc::ERANGE {
                if !result.is_null() || length == MAX_BUFFER_BYTES {
                    return None;
                }
                length = length.checked_mul(2)?;
                if length > MAX_BUFFER_BYTES {
                    return None;
                }
                continue;
            }
            if status != 0 || result.is_null() || !std::ptr::eq(result, record.as_ptr()) {
                return None;
            }
            // SAFETY: zero status and the supplied result record establish successful initialization.
            let record = unsafe { record.assume_init() };
            if record.pw_uid != user.0 || record.pw_dir.is_null() {
                return None;
            }
            // Never dereference the returned field pointer. Index only this owned buffer.
            let start = record
                .pw_dir
                .cast::<u8>()
                .addr()
                .checked_sub(buffer.as_ptr().addr())?;
            let remaining = buffer.get(start..)?;
            if remaining.is_empty() {
                return None;
            }
            let end = remaining.iter().position(|byte| *byte == 0)?;
            if end == 0 {
                return None;
            }
            let mut home = Vec::new();
            home.try_reserve_exact(end).ok()?;
            home.extend_from_slice(&remaining[..end]);
            let home = <std::ffi::OsString as std::os::unix::ffi::OsStringExt>::from_vec(home);
            return Some(std::path::PathBuf::from(home));
        }
    }

    fn canonical_directory(
        &mut self,
        original: &Self::User,
        path: &std::path::Path,
    ) -> Option<std::path::PathBuf> {
        let before = UnixUser(unsafe { libc::geteuid() });
        if !original_user_matches(original, &before, &before) {
            return None;
        }
        let observed = std::fs::canonicalize(path).ok().and_then(|canonical| {
            if std::fs::metadata(&canonical).ok()?.is_dir() {
                Some(canonical)
            } else {
                None
            }
        });
        let after = UnixUser(unsafe { libc::geteuid() });
        if !original_user_matches(original, &before, &after) {
            return None;
        }
        observed
    }

    fn finish(&mut self) -> Result<(), Self::Failure> {
        Ok(())
    }
}

#[cfg(windows)]
fn platform_backend() -> Option<windows_home::WindowsBackend> {
    Some(windows_home::WindowsBackend::new())
}

#[cfg(windows)]
mod windows_home {
    use super::{
        Backend, CanonicalHomeError, LookupCloseFailure, MAX_PATH_UTF16_UNITS, UserBinding,
        close_lookup_tokens, original_user_matches,
    };
    use std::ffi::OsString;
    use std::mem::{ManuallyDrop, align_of, offset_of, size_of};
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_TOKEN, GetLastError, HANDLE, LUID,
        RPC_E_CHANGED_MODE, S_FALSE, S_OK,
    };
    use windows_sys::Win32::Security::{
        GetLengthSid, GetTokenInformation, IsValidSid, SID, TOKEN_DUPLICATE, TOKEN_IMPERSONATE,
        TOKEN_QUERY, TOKEN_STATISTICS, TOKEN_USER, TokenImpersonation, TokenPrimary,
        TokenStatistics, TokenUser,
    };
    use windows_sys::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree,
        CoUninitialize,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentThread, OpenProcessToken, OpenThreadToken,
    };
    use windows_sys::Win32::UI::Shell::{
        FOLDERID_LocalAppData, FOLDERID_Profile, KF_FLAG_DEFAULT, SHGetKnownFolderPath,
    };
    use windows_sys::core::GUID;

    pub(super) struct WindowsBackend {
        tokens: Vec<LookupToken>,
    }

    struct LookupToken {
        handle: ManuallyDrop<OwnedHandle>,
    }

    pub(crate) struct CanonicalHomeFailure {
        close: LookupCloseFailure<LookupToken>,
    }

    impl CanonicalHomeFailure {
        pub(crate) fn dispose(&mut self) -> Result<(), CanonicalHomeError> {
            self.close.dispose()
        }
    }

    impl std::fmt::Debug for CanonicalHomeFailure {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("CanonicalHomeFailure(CloseUncertain)")
        }
    }

    impl Drop for WindowsBackend {
        fn drop(&mut self) {
            // `finish` closes the tokens. Without it, leak them instead of guessing their state.
            let originals = std::mem::take(&mut self.tokens);
            std::mem::forget(originals);
        }
    }

    pub(super) struct WindowsUser {
        index: usize,
        identity: TokenIdentity,
        sid: Vec<u8>,
    }

    #[derive(Eq, PartialEq)]
    struct TokenIdentity {
        token: (u32, i32),
        authentication: (u32, i32),
        modified: (u32, i32),
        token_type: i32,
        impersonation_level: Option<i32>,
    }

    impl PartialEq for WindowsUser {
        fn eq(&self, other: &Self) -> bool {
            self.identity == other.identity && self.sid == other.sid
        }
    }
    impl Eq for WindowsUser {}

    fn luid(value: LUID) -> (u32, i32) {
        (value.LowPart, value.HighPart)
    }

    impl WindowsBackend {
        pub(super) fn new() -> Self {
            Self { tokens: Vec::new() }
        }

        fn effective_user(&mut self) -> Option<WindowsUser> {
            let rights = TOKEN_QUERY | TOKEN_IMPERSONATE | TOKEN_DUPLICATE;
            let mut raw = null_mut();
            // The thread's own token wins. The process token counts only when there is none.
            let opened = unsafe { OpenThreadToken(GetCurrentThread(), rights, 1, &mut raw) };
            if opened == 0 {
                if unsafe { GetLastError() } != ERROR_NO_TOKEN {
                    return None;
                }
                if unsafe { OpenProcessToken(GetCurrentProcess(), rights, &mut raw) } == 0 {
                    return None;
                }
            }
            if raw.is_null() {
                return None;
            }
            // SAFETY: the successful call above made this handle ours.
            let token = unsafe { OwnedHandle::from_raw_handle(raw) };
            let index = self.tokens.len();
            self.tokens.push(LookupToken {
                handle: ManuallyDrop::new(token),
            });
            let token = self.tokens.get(index)?.handle.as_raw_handle();
            let mut statistics = TOKEN_STATISTICS::default();
            let mut written = 0_u32;
            let size: u32 = size_of::<TOKEN_STATISTICS>().try_into().ok()?;
            if unsafe {
                GetTokenInformation(
                    token,
                    TokenStatistics,
                    (&mut statistics as *mut TOKEN_STATISTICS).cast(),
                    size,
                    &mut written,
                )
            } == 0
                || written != size
            {
                return None;
            }
            let impersonation_level = if statistics.TokenType == TokenPrimary {
                None
            } else if statistics.TokenType == TokenImpersonation {
                Some(statistics.ImpersonationLevel)
            } else {
                return None;
            };
            let sid = token_sid(token)?;
            Some(WindowsUser {
                index,
                sid,
                identity: TokenIdentity {
                    token: luid(statistics.TokenId),
                    authentication: luid(statistics.AuthenticationId),
                    modified: luid(statistics.ModifiedId),
                    token_type: statistics.TokenType,
                    impersonation_level,
                },
            })
        }
    }

    fn token_sid(token: HANDLE) -> Option<Vec<u8>> {
        const MAX_TOKEN_USER_BYTES: usize = 4_096;
        let mut needed = 0_u32;
        let first = unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut needed) };
        if first != 0 || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }
        let length = usize::try_from(needed).ok()?;
        if !(size_of::<TOKEN_USER>()..=MAX_TOKEN_USER_BYTES).contains(&length) {
            return None;
        }
        // TOKEN_USER holds a pointer, so the buffer is made of pointer-sized words.
        let words = length.div_ceil(size_of::<usize>());
        let mut buffer = vec![0_usize; words];
        if align_of::<TOKEN_USER>() > align_of::<usize>() {
            return None;
        }
        let mut written = 0_u32;
        if unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut written,
            )
        } == 0
        {
            return None;
        }
        let written = usize::try_from(written).ok()?;
        if written < size_of::<TOKEN_USER>() || written > length {
            return None;
        }
        let base = buffer.as_ptr().cast::<u8>();
        let record = unsafe { &*base.cast::<TOKEN_USER>() };
        let offset = (record.User.Sid as usize).checked_sub(base as usize)?;
        if offset < size_of::<TOKEN_USER>() {
            return None;
        }
        let all = unsafe { std::slice::from_raw_parts(base, written) };
        let tail = all.get(offset..)?;
        let header = offset_of!(SID, SubAuthority);
        if tail.len() < header
            || u32::from(tail[0]) != windows_sys::Win32::System::SystemServices::SID_REVISION
            || u32::from(tail[1])
                > windows_sys::Win32::System::SystemServices::SID_MAX_SUB_AUTHORITIES
            || offset % align_of::<SID>() != 0
        {
            return None;
        }
        let size = header.checked_add(usize::from(tail[1]).checked_mul(size_of::<u32>())?)?;
        let sid = tail.get(..size)?;
        let pointer = sid.as_ptr().cast_mut().cast();
        if unsafe { IsValidSid(pointer) } == 0
            || usize::try_from(unsafe { GetLengthSid(pointer) }).ok()? != sid.len()
        {
            return None;
        }
        Some(sid.to_vec())
    }

    struct Apartment;
    impl Apartment {
        fn initialize() -> Option<Self> {
            let first = unsafe { CoInitializeEx(null(), COINIT_MULTITHREADED as u32) };
            let status = if first == RPC_E_CHANGED_MODE {
                unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) }
            } else {
                first
            };
            match status {
                S_OK | S_FALSE => Some(Self),
                _ => None,
            }
        }
    }
    impl Drop for Apartment {
        fn drop(&mut self) {
            // SAFETY: balances the one successful initialization on this thread.
            unsafe { CoUninitialize() };
        }
    }

    struct KnownFolderPath(*mut u16);
    impl Drop for KnownFolderPath {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(self.0.cast()) };
            }
        }
    }

    /// The shell's path of a folder of this token's user, or of the current user without a token.
    fn known_folder(folder: &GUID, token: HANDLE) -> Option<PathBuf> {
        let _apartment = Apartment::initialize()?;
        let mut allocated = KnownFolderPath(null_mut());
        let status = unsafe {
            SHGetKnownFolderPath(folder, KF_FLAG_DEFAULT as u32, token, &mut allocated.0)
        };
        if status != S_OK || allocated.0.is_null() {
            return None;
        }
        let mut units = Vec::new();
        for index in 0..=MAX_PATH_UTF16_UNITS {
            // SAFETY: the shell's string ends with a zero, and this loop stops there.
            let unit = unsafe { *allocated.0.add(index) };
            if unit == 0 {
                return (!units.is_empty()).then(|| PathBuf::from(OsString::from_wide(&units)));
            }
            if index == MAX_PATH_UTF16_UNITS {
                return None;
            }
            units.push(unit);
        }
        None
    }

    pub(crate) fn local_app_data() -> Option<PathBuf> {
        known_folder(&FOLDERID_LocalAppData, null_mut())
    }

    impl Backend for WindowsBackend {
        type User = WindowsUser;
        type Failure = CanonicalHomeFailure;

        fn user_binding(user: &Self::User) -> UserBinding {
            UserBinding::Windows(user.sid.clone())
        }

        fn current_user(&mut self) -> Option<Self::User> {
            self.effective_user()
        }

        fn home_for_user(&mut self, user: &Self::User) -> Option<PathBuf> {
            let token = self.tokens.get(user.index)?.handle.as_raw_handle();
            known_folder(&FOLDERID_Profile, token)
        }

        fn canonical_directory(&mut self, original: &Self::User, path: &Path) -> Option<PathBuf> {
            let before = self.current_user()?;
            if !original_user_matches(original, &before, &before) {
                return None;
            }
            let observed = std::fs::canonicalize(path).ok().and_then(|canonical| {
                std::fs::metadata(&canonical)
                    .ok()?
                    .is_dir()
                    .then_some(canonical)
            });
            let after = self.current_user()?;
            if !original_user_matches(original, &before, &after) {
                return None;
            }
            observed
        }

        fn finish(&mut self) -> Result<(), Self::Failure> {
            let originals = std::mem::take(&mut self.tokens);
            // SAFETY: LookupToken never closes its handle itself, so this is the only close.
            close_lookup_tokens(originals, |token| unsafe {
                CloseHandle(token.handle.as_raw_handle()) != 0
            })
            .map_err(|close| CanonicalHomeFailure { close })
        }
    }
}
