use super::*;
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::thread;

const ROLE: &str = "DYTEST_CONTAINED_ROLE";
const PATIENCE: Duration = Duration::from_secs(20);

/// Every process under test connects here and keeps its connection open until it dies.
struct Meeting(TcpListener);

impl Meeting {
    fn open() -> Self {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("listen for processes");
        listener.set_nonblocking(true).expect("poll for processes");
        Self(listener)
    }

    fn role(&self, name: &str) -> String {
        let port = self.0.local_addr().expect("read the port").port();
        format!("{name}:{port}")
    }

    fn arrival(&self) -> (String, TcpStream) {
        let deadline = Instant::now() + PATIENCE;
        loop {
            match self.0.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).expect("use blocking reads");
                    stream
                        .set_read_timeout(Some(PATIENCE))
                        .expect("bound every read");
                    let mut line = String::new();
                    BufReader::new(&stream)
                        .read_line(&mut line)
                        .expect("read who arrived");
                    return (line.trim_end().to_owned(), stream);
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    pause(deadline).expect("a process should have arrived");
                }
                Err(error) => panic!("accept failed: {error}"),
            }
        }
    }

    fn child_and_leaf(&self) -> [TcpStream; 2] {
        let mut arrivals = [self.arrival(), self.arrival()];
        arrivals.sort_by(|left, right| left.0.cmp(&right.0));
        assert_eq!(
            arrivals.each_ref().map(|(name, _)| name.as_str()),
            ["child", "leaf"]
        );
        arrivals.map(|(_, stream)| stream)
    }
}

fn assert_gone(streams: [TcpStream; 2]) {
    for mut stream in streams {
        match stream.read(&mut [0; 1]) {
            Ok(0) => {}
            Err(error) if error.kind() == ErrorKind::ConnectionReset => {}
            other => panic!("a process is still there: {other:?}"),
        }
    }
}

fn base_environment() -> Vec<(OsString, OsString)> {
    env::var_os("SystemRoot")
        .map(|value| ("SystemRoot".into(), value))
        .into_iter()
        .collect()
}

fn command(role: &str) -> ContainedCommand {
    let program = env::current_exe().expect("find this test program");
    let mut environment = base_environment();
    environment.push((ROLE.into(), role.into()));
    ContainedCommand {
        directory: program.parent().expect("folder of the test program").into(),
        program,
        arguments: [
            "--exact",
            "contained_child::tests::role",
            "--ignored",
            "--nocapture",
        ]
        .map(OsString::from)
        .into(),
        environment,
    }
}

/// The same command, but SIGTERM neither ends it nor what it starts.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn ignoring_sigterm(command: ContainedCommand) -> ContainedCommand {
    let mut arguments: Vec<OsString> = vec!["-c".into(), r#"trap '' TERM; exec "$0" "$@""#.into()];
    arguments.push(command.program.into());
    arguments.extend(command.arguments);
    ContainedCommand {
        program: "/bin/sh".into(),
        arguments,
        environment: command.environment,
        directory: command.directory,
    }
}

fn plain_command(role: &str) -> Command {
    let command = command(role);
    let mut plain = Command::new(command.program);
    plain
        .args(command.arguments)
        .env_clear()
        .envs(command.environment);
    plain
}

#[test]
#[ignore = "runs only as a process that another test starts"]
fn role() {
    let role = env::var(ROLE).expect("role of this process");
    let (name, port) = role.split_once(':').expect("name and port of the role");
    let mut meeting = TcpStream::connect((
        Ipv4Addr::LOCALHOST,
        port.parse::<u16>().expect("port number"),
    ))
    .expect("reach the test");
    let forever = || loop {
        thread::sleep(PATIENCE);
    };
    match name {
        "exit" => std::process::exit(7),
        "environment" => {
            let mut names: Vec<_> = env::vars_os()
                .map(|(name, _)| name.into_string().expect("Unicode variable name"))
                .collect();
            names.sort();
            writeln!(meeting, "{}", names.join(",")).expect("report the environment");
        }
        "leaf" => {
            writeln!(meeting, "leaf").expect("report the leaf");
            forever();
        }
        "child" => {
            writeln!(meeting, "child").expect("report the child");
            let mut leaf = plain_command(&format!("leaf:{port}"))
                .spawn()
                .expect("start a leaf");
            leaf.wait().expect("wait for the leaf");
            forever();
        }
        "worker" => {
            writeln!(meeting, "child").expect("report the child");
            let mut leaf = plain_command(&format!("leaf:{port}"))
                .spawn()
                .expect("start a leaf");
            thread::spawn(move || leaf.wait());
            io::stdin()
                .read_to_end(&mut Vec::new())
                .expect("wait for the end of the input");
            thread::sleep(Duration::from_secs(1));
            writeln!(meeting, "finished").expect("report the end of the work");
        }
        "app" | "app-with-worker" => {
            writeln!(meeting, "app").expect("report the owner");
            let child = if name == "app" { "child" } else { "worker" };
            let child = command(&format!("{child}:{port}"));
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            let child = ignoring_sigterm(child);
            let _child = ContainedChild::spawn(&child).expect("start a child");
            forever();
        }
        other => panic!("unknown role {other}"),
    }
}

#[test]
fn a_child_sees_only_the_given_environment() {
    let meeting = Meeting::open();
    let mut child =
        ContainedChild::spawn(&command(&meeting.role("environment"))).expect("start a child");
    let mut expected: Vec<_> = base_environment()
        .into_iter()
        .map(|(name, _)| name.into_string().expect("Unicode variable name"))
        .chain([ROLE.to_owned()])
        .collect();
    expected.sort();
    let mut names: Vec<_> = meeting.arrival().0.split(',').map(str::to_owned).collect();
    // CoreFoundation sets this in its own process as it loads.
    names.retain(|name| !cfg!(target_os = "macos") || name != "__CF_USER_TEXT_ENCODING");
    assert_eq!(names, expected);
    child.end(PATIENCE).expect("end the child");
}

#[test]
fn an_exit_is_reported_with_its_status() {
    let meeting = Meeting::open();
    let mut child = ContainedChild::spawn(&command(&meeting.role("exit"))).expect("start a child");
    let deadline = Instant::now() + PATIENCE;
    let status = loop {
        if let Some(status) = child.poll_exit().expect("ask for the exit status") {
            break status;
        }
        pause(deadline).expect("the child should have exited");
    };
    assert_eq!(status.code(), Some(7));
    assert_eq!(child.end(PATIENCE).expect("clean up").code(), Some(7));
}

#[test]
fn ending_a_child_ends_what_it_started() {
    let meeting = Meeting::open();
    let mut child = ContainedChild::spawn(&command(&meeting.role("child"))).expect("start a child");
    let streams = meeting.child_and_leaf();
    assert!(
        child
            .poll_exit()
            .expect("ask for the exit status")
            .is_none()
    );
    let status = child.end(PATIENCE).expect("end the child");
    assert!(!status.success());
    assert_gone(streams);
    assert_eq!(child.end(Duration::ZERO).expect("end it again"), status);
}

#[test]
fn dropping_a_child_ends_what_it_started() {
    let meeting = Meeting::open();
    let child = ContainedChild::spawn(&command(&meeting.role("child"))).expect("start a child");
    let streams = meeting.child_and_leaf();
    drop(child);
    assert_gone(streams);
}

/// Killed also when its test fails.
struct Owner(Child);

impl Drop for Owner {
    fn drop(&mut self) {
        self.0.kill().expect("kill the owner");
        self.0.wait().expect("reap the owner");
    }
}

fn start_owner(meeting: &Meeting, role: &str) -> (Owner, [TcpStream; 2]) {
    let owner = plain_command(&meeting.role(role))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(Owner)
        .expect("start an owner");
    assert_eq!(meeting.arrival().0, "app");
    (owner, meeting.child_and_leaf())
}

#[test]
fn nothing_outlives_an_owner_that_is_killed() {
    let meeting = Meeting::open();
    let (owner, streams) = start_owner(&meeting, "app");
    drop(owner);
    assert_gone(streams);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_child_may_finish_its_work_after_its_owner_is_killed() {
    let meeting = Meeting::open();
    let (owner, [child, leaf]) = start_owner(&meeting, "app-with-worker");
    drop(owner);
    let mut last = String::new();
    BufReader::new(&child)
        .read_line(&mut last)
        .expect("read what the child still says");
    assert_eq!(last.trim_end(), "finished");
    assert_gone([child, leaf]);
}

#[test]
fn relative_paths_are_refused() {
    let meeting = Meeting::open();
    let mut relative_program = command(&meeting.role("exit"));
    relative_program.program = "node".into();
    let mut relative_directory = command(&meeting.role("exit"));
    relative_directory.directory = "hub".into();
    for refused in [relative_program, relative_directory] {
        let error = ContainedChild::spawn(&refused)
            .err()
            .expect("refuse the command");
        assert_eq!(error.kind(), ErrorKind::InvalidInput);
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn losing_the_watcher_is_reported() {
    let meeting = Meeting::open();
    let mut child = ContainedChild::spawn(&command(&meeting.role("child"))).expect("start a child");
    let streams = meeting.child_and_leaf();
    rustix::process::kill_process(child.containment.group, rustix::process::Signal::KILL)
        .expect("kill the watcher");
    let deadline = Instant::now() + PATIENCE;
    while child.poll_exit().is_ok() {
        pause(deadline).expect("the loss should be noticed");
    }
    child.end(PATIENCE).expect("end the child");
    assert_gone(streams);
}
