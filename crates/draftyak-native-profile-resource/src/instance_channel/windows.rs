use std::fs::{File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null_mut;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
    SE_KERNEL_OBJECT,
};
use windows_sys::Win32::Security::{
    EqualSid, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
    PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT, PeekNamedPipe,
};

const POLL: Duration = Duration::from_millis(5);
const ANSWER_BUFFER: u32 = 16;
const MESSAGE_BUFFER: u32 = 4096;

/// A named pipe called after the profile directory's file identity.
pub(crate) struct Address {
    name: String,
    // Aligned as Windows requires for a security identifier.
    user: Vec<u32>,
}

impl Address {
    pub(crate) fn for_directory(volume: u64, id: [u8; 16], user: &[u8]) -> Self {
        let id = u128::from_le_bytes(id);
        Self {
            name: format!(r"\\.\pipe\com.draftyak.client.{volume:016x}.{id:032x}"),
            user: aligned(user),
        }
    }

    #[cfg(test)]
    pub(super) fn expecting(self, user: &[u8]) -> Self {
        Self {
            user: aligned(user),
            ..self
        }
    }

    pub(super) fn connect(&self) -> io::Result<Connection> {
        // The other end may learn who this is, but can't act in this user's name.
        let pipe = OpenOptions::new()
            .read(true)
            .write(true)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(&self.name)?;
        // Any account could have made a pipe with this name.
        if !self.is_owner_of(&pipe)? {
            return Err(ErrorKind::PermissionDenied.into());
        }
        Ok(Connection {
            pipe,
            accepted: false,
        })
    }

    fn is_owner_of(&self, pipe: &File) -> io::Result<bool> {
        let mut owner: PSID = null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        // SAFETY: the pipe handle is live, and both results are written before a zero return.
        let status = unsafe {
            GetSecurityInfo(
                pipe.as_raw_handle(),
                SE_KERNEL_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut descriptor,
            )
        };
        if status != 0 {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
        let _descriptor = LocalDescriptor(descriptor);
        // SAFETY: `owner` points into the descriptor, which lives until the end of this function,
        // and `user` holds a complete identifier that Windows returned for this process.
        Ok(!owner.is_null() && unsafe { EqualSid(owner, self.user.as_ptr() as PSID) } != 0)
    }

    fn user_text(&self) -> String {
        let bytes: Vec<u8> = self
            .user
            .iter()
            .flat_map(|word| word.to_ne_bytes())
            .collect();
        let authority = bytes[2..8]
            .iter()
            .fold(0u64, |value, byte| (value << 8) | u64::from(*byte));
        self.user[2..2 + usize::from(bytes[1])]
            .iter()
            .fold(format!("S-{}-{authority}", bytes[0]), |text, part| {
                format!("{text}-{part}")
            })
    }
}

fn aligned(user: &[u8]) -> Vec<u32> {
    user.chunks(4)
        .map(|chunk| {
            let mut word = [0; 4];
            word[..chunk.len()].copy_from_slice(chunk);
            u32::from_ne_bytes(word)
        })
        .collect()
}

struct LocalDescriptor(PSECURITY_DESCRIPTOR);

impl LocalDescriptor {
    // Owned by the user, who is also the only account that may open it.
    fn private_to(address: &Address) -> io::Result<Self> {
        let user = address.user_text();
        let text = wide(&format!("O:{user}D:P(A;;GRGW;;;{user})"));
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        // SAFETY: `text` ends with a zero, and the call allocates the descriptor it returns.
        let made = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        };
        if made == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(descriptor))
    }
}

impl Drop for LocalDescriptor {
    fn drop(&mut self) {
        // SAFETY: Windows allocated this descriptor for the caller, and nothing else frees it.
        unsafe { LocalFree(self.0) };
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

pub(super) struct Endpoint(File);

/// Ends the wait of an endpoint.
pub(super) struct Waker(Address);

impl Waker {
    // The pipe keeps its name for as long as the endpoint lives, so this reaches it.
    pub(super) fn wake(&self) {
        let _ = self.0.connect();
    }
}

impl Endpoint {
    pub(super) fn open(address: Address) -> io::Result<(Self, Waker)> {
        let descriptor = LocalDescriptor::private_to(&address)?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };
        let name = wide(&address.name);
        // SAFETY: the name ends with a zero, and the name, the attributes and their descriptor
        // live for the whole call.
        let raw = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                ANSWER_BUFFER,
                MESSAGE_BUFFER,
                0,
                &attributes,
            )
        };
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the call succeeded, so this is a new handle that nothing else owns.
        let pipe = unsafe { OwnedHandle::from_raw_handle(raw) };
        Ok((Self(pipe.into()), Waker(address)))
    }

    pub(super) fn next(&mut self) -> io::Result<Connection> {
        let pipe = self.0.try_clone()?;
        // SAFETY: the pipe handle is live and synchronous, so the call takes no other memory.
        if unsafe { ConnectNamedPipe(self.0.as_raw_handle(), null_mut()) } == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) {
                disconnect(&self.0);
                return Err(error);
            }
        }
        Ok(Connection {
            pipe,
            accepted: true,
        })
    }
}

fn disconnect(pipe: &File) {
    // SAFETY: the pipe handle is live, and the call takes no memory.
    unsafe { DisconnectNamedPipe(pipe.as_raw_handle()) };
}

pub(super) struct Connection {
    pipe: File,
    accepted: bool,
}

impl Connection {
    // A read from a pipe can't be given a time limit, so this only reads what has arrived.
    pub(super) fn read_exact(&mut self, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            let arrived = self.arrived()? as usize;
            if arrived == 0 {
                pause(deadline)?;
                continue;
            }
            let wanted = arrived.min(bytes.len());
            match self.pipe.read(&mut bytes[..wanted])? {
                0 => return Err(ErrorKind::UnexpectedEof.into()),
                count => bytes = &mut bytes[count..],
            }
        }
        Ok(())
    }

    // Never waits: one message or answer always fits in the empty buffer of its direction.
    pub(super) fn write_all(&mut self, bytes: &[u8], _deadline: Instant) -> io::Result<()> {
        self.pipe.write_all(bytes)
    }

    // Disconnecting discards an answer that the client hasn't read yet.
    pub(super) fn wait_for_close(&mut self, deadline: Instant) {
        while self.arrived().is_ok() && pause(deadline).is_ok() {}
    }

    fn arrived(&self) -> io::Result<u32> {
        let mut available = 0;
        // SAFETY: the pipe handle is live, and only `available` is written.
        let peeked = unsafe {
            PeekNamedPipe(
                self.pipe.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        };
        if peeked == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(available)
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if self.accepted {
            disconnect(&self.pipe);
        }
    }
}

fn pause(deadline: Instant) -> io::Result<()> {
    if Instant::now() >= deadline {
        return Err(ErrorKind::TimedOut.into());
    }
    std::thread::sleep(POLL);
    Ok(())
}
