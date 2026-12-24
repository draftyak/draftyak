//! A hub is healthy when its own code answers on its port. The operating system accepts
//! connections for a hub that hangs, so this starts a TLS handshake and waits for the reply.

use std::io::{self, ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

const HANDSHAKE_RECORD: u8 = 22;
const SERVER_HELLO: u8 = 2;

/// Whether the hub on this port answers within the time limit. The handshake is dropped after the
/// first reply: it presents no certificate and proves nothing about either side.
pub(super) fn answers(port: u16, within: Duration) -> bool {
    reply_type(port, within).is_ok_and(|kind| kind == (HANDSHAKE_RECORD, SERVER_HELLO))
}

fn reply_type(port: u16, within: Duration) -> io::Result<(u8, u8)> {
    let deadline = Instant::now() + within;
    let left = || match deadline.saturating_duration_since(Instant::now()) {
        Duration::ZERO => Err(io::Error::from(ErrorKind::TimedOut)),
        left => Ok(left),
    };
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, left()?)?;
    stream.set_write_timeout(Some(left()?))?;
    stream.write_all(&client_hello())?;
    // Record type, version and length, then the type of the first handshake message.
    let mut head = [0; 6];
    let mut filled = 0;
    while filled < head.len() {
        stream.set_read_timeout(Some(left()?))?;
        match stream.read(&mut head[filled..]) {
            Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
            Ok(count) => filled += count,
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok((head[0], head[5]))
}

/// A TLS 1.3 ClientHello. Nothing is ever encrypted, so its random bytes are fixed and its X25519
/// share is the curve's base point.
fn client_hello() -> Vec<u8> {
    let mut share = vec![0, 0x1d];
    let mut base_point = [0; 32];
    base_point[0] = 9;
    with_length::<2>(&mut share, &base_point);

    let mut extensions = Vec::new();
    for (kind, body) in [
        // supported_versions: TLS 1.3.
        (43u16, prefixed::<1>(&[3, 4])),
        // supported_groups: X25519 and P-256.
        (10, prefixed::<2>(&[0, 0x1d, 0, 0x17])),
        // signature_algorithms: ECDSA with P-256, RSA-PSS and Ed25519.
        (13, prefixed::<2>(&[4, 3, 8, 4, 8, 7])),
        // key_share.
        (51, prefixed::<2>(&share)),
    ] {
        extensions.extend_from_slice(&kind.to_be_bytes());
        with_length::<2>(&mut extensions, &body);
    }

    let mut hello = vec![3, 3];
    hello.extend_from_slice(b"DraftYak asks: is the hub there?");
    with_length::<1>(&mut hello, &[]);
    // The three TLS 1.3 cipher suites.
    with_length::<2>(&mut hello, &[19, 1, 19, 2, 19, 3]);
    with_length::<1>(&mut hello, &[0]);
    with_length::<2>(&mut hello, &extensions);

    let mut handshake = vec![1];
    with_length::<3>(&mut handshake, &hello);
    let mut record = vec![HANDSHAKE_RECORD, 3, 1];
    with_length::<2>(&mut record, &handshake);
    record
}

// Appends the length of `body` as a big-endian number of `N` bytes, then `body`.
fn with_length<const N: usize>(into: &mut Vec<u8>, body: &[u8]) {
    let length = body.len().to_be_bytes();
    into.extend_from_slice(&length[length.len() - N..]);
    into.extend_from_slice(body);
}

fn prefixed<const N: usize>(body: &[u8]) -> Vec<u8> {
    let mut prefixed = Vec::new();
    with_length::<N>(&mut prefixed, body);
    prefixed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    const SOON: Duration = Duration::from_millis(300);
    const PATIENCE: Duration = Duration::from_secs(10);

    fn hub(reply: &'static [&'static [u8]]) -> (u16, thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen");
        let port = listener.local_addr().expect("read the port").port();
        let served = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept the check");
            let mut hello = vec![0; client_hello().len()];
            stream.read_exact(&mut hello).expect("read the hello");
            for part in reply {
                stream.write_all(part).expect("reply");
                stream.flush().expect("send the part");
                thread::sleep(Duration::from_millis(20));
            }
            let _ = stream.read(&mut [0; 1]);
            hello
        });
        (port, served)
    }

    #[test]
    fn a_server_hello_is_healthy_even_in_parts() {
        let (port, served) = hub(&[b"\x16\x03\x03", b"\x00\x04\x02", b"\x00\x00\x00"]);
        assert!(answers(port, PATIENCE));
        assert_eq!(served.join().expect("the hub side"), client_hello());
    }

    #[test]
    fn an_alert_or_another_protocol_is_not_healthy() {
        const ALERT: &[&[u8]] = &[b"\x15\x03\x03\x00\x02\x02\x28"];
        const HTTP: &[&[u8]] = &[b"HTTP/1.1 400 Bad Request"];
        for reply in [ALERT, HTTP] {
            let (port, served) = hub(reply);
            assert!(!answers(port, PATIENCE));
            served.join().expect("the hub side");
        }
    }

    #[test]
    fn a_hub_that_accepts_but_never_answers_is_not_healthy() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen");
        let port = listener.local_addr().expect("read the port").port();
        let start = Instant::now();
        assert!(!answers(port, SOON));
        assert!(start.elapsed() < PATIENCE);
        drop(listener);
        assert!(!answers(port, SOON));
    }

    #[test]
    fn every_length_in_the_hello_is_right() {
        let hello = client_hello();
        let number = |range: std::ops::Range<usize>| {
            hello[range]
                .iter()
                .fold(0, |value, byte| value * 256 + usize::from(*byte))
        };
        assert_eq!(number(3..5), hello.len() - 5);
        assert_eq!(number(6..9), hello.len() - 9);
        // Version, random, an empty session id, three suites and one compression method.
        let extensions = 9 + 2 + 32 + 1 + 8 + 2;
        assert_eq!(
            number(extensions..extensions + 2),
            hello.len() - extensions - 2
        );
        let mut at = extensions + 2;
        while at < hello.len() {
            at += 4 + number(at + 2..at + 4);
        }
        assert_eq!(at, hello.len());
    }
}
