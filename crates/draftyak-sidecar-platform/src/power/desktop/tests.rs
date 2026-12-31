//! Stand-ins for a desktop's services, on a message bus of the test's own.

use std::ffi::CString;
use std::io::{BufRead, BufReader, ErrorKind};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};
use std::{env, fs, thread};

use dbus::blocking::Connection;
use dbus::channel::{MatchingReceiver, Sender};
use dbus::message::MatchRule;

use super::{DAEMON, DAEMON_PATH, POWER, SESSION, inhibit};
use crate::PlatformError;

const WAIT: Duration = Duration::from_secs(10);

struct Bus {
    daemon: Child,
    folder: PathBuf,
    address: String,
}

impl Bus {
    /// `None` on a system without the bus's own program, where the test has nothing to say.
    fn start(name: &str) -> Option<Self> {
        let folder = env::temp_dir().join(format!("dytest-{name}-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        let started = Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--print-address"])
            .arg(format!("--address=unix:path={}/bus", folder.display()))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn();
        let mut daemon = match started {
            Ok(daemon) => daemon,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                assert!(
                    env::var("DRAFTYAK_STRICT_SKIPS").as_deref() != Ok("1"),
                    "there is no dbus-daemon"
                );
                eprintln!("skipped: there is no dbus-daemon");
                fs::remove_dir_all(&folder).unwrap();
                return None;
            }
            Err(error) => panic!("{error}"),
        };
        let mut address = String::new();
        BufReader::new(daemon.stdout.take().unwrap())
            .read_line(&mut address)
            .unwrap();
        Some(Self {
            daemon,
            folder,
            address: address.trim().to_owned(),
        })
    }

    fn connect(&self) -> Connection {
        Connection::new_address(&self.address).unwrap()
    }

    /// Runs until the bus ends, and hears who calls it, where and with what.
    fn serve(&self, service: &'static str, agrees: bool) -> Receiver<(String, String)> {
        let bus = self.connect();
        bus.request_name(service, false, false, false).unwrap();
        let (heard, calls) = mpsc::channel();
        let answer = move |call: dbus::Message, bus: &Connection| {
            let (path, method) = (call.path().unwrap(), call.member().unwrap());
            let what = if service == SESSION {
                let (who, window, why, flags): (String, u32, String, u32) = call.read4().unwrap();
                format!("{path} {method} {who:?} {window} {why:?} {flags}")
            } else {
                let (who, why): (String, String) = call.read2().unwrap();
                format!("{path} {method} {who:?} {why:?}")
            };
            let interface = call.interface().unwrap();
            let caller = call.sender().unwrap().to_string();
            heard.send((caller, format!("{interface} {what}"))).unwrap();
            let reply = if agrees {
                call.method_return().append1(7u32)
            } else {
                let refusal = "org.freedesktop.DBus.Error.AccessDenied".into();
                call.error(&refusal, &CString::new("synthetic").unwrap())
            };
            bus.send(reply).is_ok()
        };
        bus.start_receive(MatchRule::new_method_call(), Box::new(answer));
        thread::spawn(move || while bus.process(WAIT).is_ok() {});
        calls
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        let _ = self.daemon.kill();
        let _ = self.daemon.wait();
        let _ = fs::remove_dir_all(&self.folder);
    }
}

fn is_connected(bus: &Connection, name: &str) -> bool {
    let (connected,): (bool,) = bus
        .with_proxy(DAEMON, DAEMON_PATH, WAIT)
        .method_call(DAEMON, "NameHasOwner", (name,))
        .unwrap();
    connected
}

#[test]
fn each_desktop_is_asked_in_its_own_way_until_the_hold_ends() {
    let Some(bus) = Bus::start("desktops") else {
        return;
    };
    let gnome = bus.serve(SESSION, true);
    let power = bus.serve(POWER, true);
    let hold = bus.connect();
    let answers = inhibit(&hold, "DraftYak test", "a send is due");
    assert_eq!(answers, [Ok(()), Ok(())]);

    let (caller, asked) = gnome.recv_timeout(WAIT).unwrap();
    assert_eq!(
        asked,
        "org.gnome.SessionManager /org/gnome/SessionManager Inhibit \"DraftYak test\" 0 \
         \"a send is due\" 4"
    );
    let (same, asked) = power.recv_timeout(WAIT).unwrap();
    assert_eq!(same, caller);
    assert_eq!(
        asked,
        "org.freedesktop.PowerManagement.Inhibit /org/freedesktop/PowerManagement/Inhibit Inhibit \
         \"DraftYak test\" \"a send is due\""
    );

    // Both services let go of an inhibitor once its owner has left the bus.
    let other = bus.connect();
    assert!(is_connected(&other, &caller));
    drop(hold);
    let started = Instant::now();
    while is_connected(&other, &caller) {
        assert!(started.elapsed() < WAIT, "the hold didn't end");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_desktop_that_refuses_is_told_from_one_that_is_not_there() {
    let Some(bus) = Bus::start("refusal") else {
        return;
    };
    let hold = bus.connect();
    assert_eq!(inhibit(&hold, "DraftYak test", "a send is due"), []);
    let _calls = bus.serve(SESSION, false);
    let answers = inhibit(&hold, "DraftYak test", "a send is due");
    assert_eq!(answers, [Err(PlatformError::Refused)]);
}
