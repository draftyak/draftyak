//! Lets a second start of the app hand one bounded message to the app that holds the profile.

use std::io::{self, ErrorKind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use zeroize::Zeroizing;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "instance_channel/unix.rs"]
mod platform;
#[cfg(windows)]
#[allow(unsafe_code)]
#[path = "instance_channel/windows.rs"]
mod platform;

pub(crate) use platform::Address;
use platform::{Connection, Endpoint};

pub const MAX_INSTANCE_MESSAGE_BYTES: usize = 2048;

const SERVE_WITHIN: Duration = Duration::from_secs(2);
const ANSWER_WITHIN: Duration = Duration::from_secs(4);
const RETRY: Duration = Duration::from_millis(20);
const TAKEN: u8 = 1;
const REFUSED: u8 = 0;

/// Where the app that holds one profile listens. It comes only from a checked profile directory.
pub struct InstanceAddress(Address);

impl InstanceAddress {
    pub(crate) fn new(address: Address) -> Self {
        Self(address)
    }

    /// Starts to listen. `accept` gets one complete message at a time and says whether it was
    /// taken. Only the holder of the profile may call this.
    pub fn listen(
        self,
        mut accept: impl FnMut(&[u8]) -> bool + Send + 'static,
    ) -> io::Result<InstanceListener> {
        let mut endpoint = Endpoint::open(&self.0)?;
        let stopping = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stopping);
        let worker = thread::Builder::new()
            .name("instance-listener".into())
            .spawn(move || {
                while !stopped.load(Ordering::Acquire) {
                    match endpoint.next() {
                        Ok(mut connection) if !stopped.load(Ordering::Acquire) => {
                            let _ = serve(&mut connection, &stopped, &mut accept);
                        }
                        Ok(_) => {}
                        Err(_) => thread::sleep(RETRY),
                    }
                }
            })?;
        Ok(InstanceListener {
            address: self.0,
            stopping,
            worker: Some(worker),
        })
    }

    /// Hands a message to the running app and returns whether it was taken.
    pub fn send(&self, message: &[u8]) -> io::Result<bool> {
        if !(1..=MAX_INSTANCE_MESSAGE_BYTES).contains(&message.len()) {
            return Err(ErrorKind::InvalidInput.into());
        }
        let deadline = Instant::now() + ANSWER_WITHIN;
        let mut connection = self.0.connect()?;
        let mut frame = Zeroizing::new(Vec::with_capacity(4 + message.len()));
        frame.extend_from_slice(&(message.len() as u32).to_be_bytes());
        frame.extend_from_slice(message);
        connection.write_all(&frame, deadline)?;
        let mut answer = [REFUSED];
        connection.read_exact(&mut answer, deadline)?;
        Ok(answer == [TAKEN])
    }
}

/// Stops listening when dropped, which waits for a message that is being read.
#[must_use = "dropping the listener stops it"]
pub struct InstanceListener {
    address: Address,
    stopping: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl InstanceListener {
    /// Takes and answers no message any more, as if nobody listened. It returns at once, unlike a
    /// drop.
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
    }
}

impl Drop for InstanceListener {
    fn drop(&mut self) {
        self.stop();
        if let Some(worker) = self.worker.take() {
            while !worker.is_finished() {
                // A connection wakes the worker from its wait for the next one.
                let _ = self.address.connect();
                thread::sleep(RETRY);
            }
            let _ = worker.join();
        }
    }
}

fn serve(
    connection: &mut Connection,
    stopped: &AtomicBool,
    accept: &mut impl FnMut(&[u8]) -> bool,
) -> io::Result<()> {
    let deadline = Instant::now() + SERVE_WITHIN;
    let mut length = [0; 4];
    connection.read_exact(&mut length, deadline)?;
    let length = u32::from_be_bytes(length) as usize;
    let taken = (1..=MAX_INSTANCE_MESSAGE_BYTES).contains(&length) && {
        let mut message = Zeroizing::new(vec![0; length]);
        connection.read_exact(&mut message, deadline)?;
        if stopped.load(Ordering::Acquire) {
            return Err(ErrorKind::ConnectionAborted.into());
        }
        accept(&message)
    };
    connection.write_all(&[if taken { TAKEN } else { REFUSED }], deadline)?;
    connection.wait_for_close(deadline);
    Ok(())
}

#[cfg(test)]
mod tests;
