use std::fs::{self, Permissions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// Short, because the whole path of a socket has to fit in about 100 bytes.
const SOCKET_NAME: &str = "app.sock";

/// A socket in the profile directory, which only the current user can enter.
pub(crate) struct Address(PathBuf);

impl Address {
    pub(crate) fn in_directory(directory: &Path) -> Self {
        Self(directory.join(SOCKET_NAME))
    }

    pub(super) fn connect(&self) -> io::Result<Connection> {
        UnixStream::connect(&self.0).map(Connection)
    }
}

pub(super) struct Endpoint {
    listener: UnixListener,
    path: PathBuf,
}

impl Endpoint {
    pub(super) fn open(address: &Address) -> io::Result<Self> {
        // The caller holds the profile, so a socket that is already here was left by an app that
        // ended without removing it.
        match fs::symlink_metadata(&address.0) {
            Ok(entry) if entry.file_type().is_socket() => fs::remove_file(&address.0)?,
            Ok(_) => return Err(ErrorKind::AlreadyExists.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let endpoint = Self {
            listener: UnixListener::bind(&address.0)?,
            path: address.0.clone(),
        };
        fs::set_permissions(&endpoint.path, Permissions::from_mode(0o600))?;
        Ok(endpoint)
    }

    pub(super) fn next(&mut self) -> io::Result<Connection> {
        let (stream, _) = self.listener.accept()?;
        Ok(Connection(stream))
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(super) struct Connection(UnixStream);

impl Connection {
    pub(super) fn read_exact(&mut self, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            match self.0.set_read_timeout(Some(left(deadline)?)) {
                // macOS refuses a time limit once the other end has closed. What it sent before can
                // still be read then, and no read waits any more.
                Err(error)
                    if cfg!(target_os = "macos") && error.raw_os_error() == Some(libc::EINVAL) => {}
                set => set?,
            }
            match self.0.read(bytes) {
                Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
                Ok(count) => bytes = &mut bytes[count..],
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub(super) fn write_all(&mut self, bytes: &[u8], deadline: Instant) -> io::Result<()> {
        self.0.set_write_timeout(Some(left(deadline)?))?;
        self.0.write_all(bytes)
    }

    // The answer stays readable after this end closes.
    pub(super) fn wait_for_close(&mut self, _deadline: Instant) {}
}

fn left(deadline: Instant) -> io::Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        Err(ErrorKind::TimedOut.into())
    } else {
        Ok(left)
    }
}
