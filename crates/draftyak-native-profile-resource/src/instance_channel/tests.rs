use super::*;
use crate::native_profile_admission::test_base::trusted_base;
use crate::{NativeProfileOwner, NativeProfileResourceError};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::mpsc;

static SEQUENCE: AtomicU64 = AtomicU64::new(0);
const IDENTIFIER: &str = "com.draftyak.client";

struct Profile {
    root: PathBuf,
    owner: NativeProfileOwner,
}

impl Profile {
    fn hold() -> Self {
        let root = trusted_base().join(format!(
            "DYTEST-instance-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let owner = NativeProfileOwner::acquire(&root.join("draftyak"), IDENTIFIER)
            .expect("hold a profile");
        Self { root, owner }
    }

    fn address(&self) -> InstanceAddress {
        self.owner.instance_address().expect("address of the owner")
    }

    fn second_start(&self) -> InstanceAddress {
        let mut failure = NativeProfileOwner::acquire(&self.root.join("draftyak"), IDENTIFIER)
            .expect_err("the profile is held");
        assert_eq!(failure.error(), NativeProfileResourceError::InUse);
        let address = failure.running_instance().expect("address of the holder");
        failure.dispose().expect("release the second start");
        address
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        self.owner.dispose().expect("release the profile");
        fs::remove_dir_all(&self.root).expect("remove the test profile");
    }
}

fn listen(address: InstanceAddress) -> (InstanceListener, mpsc::Receiver<Vec<u8>>) {
    let (seen, messages) = mpsc::channel();
    let listener = address
        .listen(move |message| {
            seen.send(message.to_vec()).expect("report the message");
            message != b"DYTEST refuse"
        })
        .expect("listen for other starts");
    (listener, messages)
}

fn send_soon(address: &InstanceAddress, message: &[u8]) -> bool {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match address.send(message) {
            Ok(taken) => return taken,
            Err(error) if Instant::now() >= deadline => panic!("never answered: {error}"),
            Err(_) => thread::sleep(RETRY),
        }
    }
}

#[test]
fn a_second_start_hands_its_message_to_the_holder() {
    let profile = Profile::hold();
    let (_listener, messages) = listen(profile.address());
    let running = profile.second_start();
    let longest = vec![0xa5; MAX_INSTANCE_MESSAGE_BYTES];
    for (message, taken) in [
        (&b"DYTEST take"[..], true),
        (b"DYTEST refuse", false),
        (&longest, true),
    ] {
        assert_eq!(send_soon(&running, message), taken);
        assert_eq!(messages.try_recv().expect("the holder saw it"), message);
    }
}

#[test]
fn messages_outside_the_limits_never_reach_the_holder() {
    let profile = Profile::hold();
    let (_listener, messages) = listen(profile.address());
    let running = profile.second_start();
    for message in [vec![], vec![0; MAX_INSTANCE_MESSAGE_BYTES + 1]] {
        let error = running.send(&message).expect_err("refuse the length");
        assert_eq!(error.kind(), ErrorKind::InvalidInput);
    }
    for length in [0, MAX_INSTANCE_MESSAGE_BYTES as u32 + 1, u32::MAX] {
        let deadline = Instant::now() + ANSWER_WITHIN;
        let mut connection = loop {
            match running.0.connect() {
                Ok(connection) => break connection,
                Err(error) if Instant::now() >= deadline => panic!("never connected: {error}"),
                Err(_) => thread::sleep(RETRY),
            }
        };
        connection
            .write_all(&length.to_be_bytes(), deadline)
            .expect("send a length");
        let mut answer = [TAKEN];
        connection
            .read_exact(&mut answer, deadline)
            .expect("read the answer");
        assert_eq!(answer, [REFUSED]);
    }
    assert!(messages.try_recv().is_err());
}

#[test]
fn a_silent_or_broken_client_does_not_keep_others_out() {
    let profile = Profile::hold();
    let (_listener, messages) = listen(profile.address());
    let running = profile.second_start();
    let silent = running.0.connect().expect("connect and stay silent");
    let mut partial = None;
    while partial.is_none() {
        partial = running.0.connect().ok();
        thread::sleep(RETRY);
    }
    let mut partial = partial.expect("connect again");
    let deadline = Instant::now() + ANSWER_WITHIN;
    let _ = partial.write_all(&[0, 0, 0, 9, b'D'], deadline);
    drop(partial);
    assert!(send_soon(&running, b"DYTEST after"));
    assert_eq!(messages.recv().expect("one message"), b"DYTEST after");
    assert!(messages.try_recv().is_err());
    drop(silent);
}

#[test]
fn a_stopped_listener_is_gone_and_can_be_started_again() {
    let profile = Profile::hold();
    let running = profile.second_start();
    assert!(running.send(b"DYTEST early").is_err());
    for _ in 0..2 {
        let (listener, messages) = listen(profile.address());
        assert!(send_soon(&running, b"DYTEST"));
        drop(listener);
        assert_eq!(messages.iter().count(), 1);
        assert!(running.send(b"DYTEST late").is_err());
    }
}

#[test]
fn a_listener_that_stops_waits_for_nobody_and_takes_nothing_more() {
    let profile = Profile::hold();
    let (listener, messages) = listen(profile.address());
    let running = profile.second_start();
    let mut slow = running.0.connect().expect("connect and say nothing yet");
    let deadline = Instant::now() + ANSWER_WITHIN;
    slow.write_all(&[0, 0, 0, 6], deadline)
        .expect("send a length");
    // Most often the listener reads by now.
    thread::sleep(5 * RETRY);
    let asked = Instant::now();
    listener.stop();
    assert!(asked.elapsed() < SERVE_WITHIN / 2);
    let _ = slow.write_all(b"DYTEST", deadline);
    let mut answer = [REFUSED];
    slow.read_exact(&mut answer, deadline)
        .expect_err("a further start has to try again");
    assert!(running.send(b"DYTEST").is_err());
    assert!(messages.try_recv().is_err());
    drop(listener);
    let (_listener, _messages) = listen(profile.address());
    assert!(send_soon(&running, b"DYTEST"));
}

#[test]
fn only_a_held_profile_has_a_running_instance() {
    let profile = Profile::hold();
    let mut failure = NativeProfileOwner::acquire(&profile.root.join("draftyak"), "com.example")
        .expect_err("the identifier does not match");
    assert!(failure.running_instance().is_none());
    failure.dispose().expect("nothing is held");
}

#[cfg(windows)]
#[test]
fn a_pipe_of_another_account_gets_nothing() {
    let profile = Profile::hold();
    let (_listener, messages) = listen(profile.address());
    let local_system = [1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0];
    let running = profile.second_start().0;
    let expected = InstanceAddress(running.expecting(&local_system));
    let error = expected
        .send(b"DYTEST")
        .expect_err("refuse the pipe's owner");
    assert_eq!(error.kind(), ErrorKind::PermissionDenied);
    assert!(messages.try_recv().is_err());
}

#[cfg(windows)]
#[test]
fn a_name_that_is_already_in_use_is_refused() {
    let profile = Profile::hold();
    let (_listener, _messages) = listen(profile.address());
    assert!(profile.address().listen(|_| true).is_err());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn an_answer_is_read_even_when_the_other_end_has_closed() {
    let profile = Profile::hold();
    let (mut endpoint, _waker) =
        Endpoint::open(profile.address().0).expect("listen for other starts");
    let mut further = profile.second_start().0.connect().expect("connect");
    let deadline = Instant::now() + ANSWER_WITHIN;
    let mut running = endpoint.next().expect("accept the connection");
    running
        .write_all(&[TAKEN], deadline)
        .expect("send the answer");
    drop(running);
    let mut answer = [REFUSED];
    further
        .read_exact(&mut answer, deadline)
        .expect("read the answer");
    assert_eq!(answer, [TAKEN]);
    let error = further
        .read_exact(&mut answer, deadline)
        .expect_err("nothing comes after the answer");
    assert_eq!(error.kind(), ErrorKind::UnexpectedEof);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_listener_ends_without_its_socket_and_leaves_another_one_alone() {
    use std::os::unix::net::UnixListener;

    let profile = Profile::hold();
    let path = profile.root.join("draftyak/app.sock");
    let end = |listener: InstanceListener| {
        let (done, ended) = mpsc::channel();
        thread::spawn(move || {
            drop(listener);
            done.send(())
        });
        ended.recv_timeout(ANSWER_WITHIN)
    };
    let (listener, _messages) = listen(profile.address());
    fs::remove_file(&path).expect("take the socket away");
    assert_eq!(end(listener), Ok(()));

    let (listener, _messages) = listen(profile.address());
    fs::remove_file(&path).expect("take the socket away");
    let other = UnixListener::bind(&path).expect("put another socket there");
    other.set_nonblocking(true).expect("look without waiting");
    assert_eq!(end(listener), Ok(()));
    let error = other.accept().expect_err("nobody has connected to it");
    assert_eq!(error.kind(), ErrorKind::WouldBlock);
    assert!(path.exists());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_left_over_socket_is_replaced_but_nothing_else_is() {
    use std::os::unix::fs::PermissionsExt;

    let profile = Profile::hold();
    let running = profile.second_start();
    let path = profile.root.join("draftyak/app.sock");
    drop(std::os::unix::net::UnixListener::bind(&path).expect("leave a socket"));
    {
        let (_listener, _messages) = listen(profile.address());
        let mode = fs::metadata(&path).expect("read the socket").permissions();
        assert_eq!(mode.mode() & 0o777, 0o600);
        assert!(send_soon(&running, b"DYTEST"));
    }
    assert!(!path.exists());
    fs::write(&path, b"DYTEST").expect("put a file there");
    assert!(profile.address().listen(|_| true).is_err());
    assert_eq!(fs::read(&path).expect("the file is untouched"), b"DYTEST");
}
