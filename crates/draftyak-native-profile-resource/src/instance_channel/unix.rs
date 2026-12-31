use std::fs::{self, Permissions};
use std::io::{self, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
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
    file: (u64, u64),
    woken: UnixStream,
}

/// Ends the wait of an endpoint, also when nothing can reach its socket any more.
pub(super) struct Waker(UnixStream);

impl Waker {
    pub(super) fn wake(&self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

impl Endpoint {
    pub(super) fn open(Address(path): Address) -> io::Result<(Self, Waker)> {
        // The caller holds the profile, so a socket that is already here was left by an app that
        // ended without removing it.
        match fs::symlink_metadata(&path) {
            Ok(entry) if entry.file_type().is_socket() => fs::remove_file(&path)?,
            Ok(_) => return Err(ErrorKind::AlreadyExists.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let (waker, woken) = UnixStream::pair()?;
        let endpoint = Self {
            listener: UnixListener::bind(&path)?,
            file: file_at(&path)?,
            path,
            woken,
        };
        fs::set_permissions(&endpoint.path, Permissions::from_mode(0o600))?;
        endpoint.listener.set_nonblocking(true)?;
        Ok((endpoint, Waker(waker)))
    }

    /// Waits for the next connection. Fails when it was woken instead.
    pub(super) fn next(&mut self) -> io::Result<Connection> {
        let mut waits =
            [self.woken.as_raw_fd(), self.listener.as_raw_fd()].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
        // SAFETY: `waits` has as many entries as the call is told, and lives until it returns.
        if unsafe { libc::poll(waits.as_mut_ptr(), waits.len() as libc::nfds_t, -1) } < 0 {
            return Err(io::Error::last_os_error());
        }
        if waits[0].revents != 0 {
            return Err(ErrorKind::Interrupted.into());
        }
        let (stream, _) = self.listener.accept()?;
        // On macOS a connection starts in the mode of its listener.
        stream.set_nonblocking(false)?;
        Ok(Connection(stream))
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        // Once the profile's folder was moved away, another app can have its own socket here.
        if file_at(&self.path).is_ok_and(|file| file == self.file) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// What tells one file from every other: its device and its number there.
fn file_at(path: &Path) -> io::Result<(u64, u64)> {
    fs::symlink_metadata(path).map(|entry| (entry.dev(), entry.ino()))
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
