//! Starts this test program again for one of its tests. The system's toolkit starts once in a
//! process and stays on the thread that started it, so a test with a real event loop needs a
//! process of its own.

use std::{
    env,
    process::Command,
    thread,
    time::{Duration, Instant},
};

const TEST: &str = "DYTEST_OWN_PROCESS";
/// Each of these tests has shorter limits of its own.
const LIMIT: Duration = Duration::from_secs(180);

/// The test that this process was started for.
pub fn own_test() -> Option<String> {
    env::var(TEST).ok()
}

/// Whether `test` passes in a new process, which gets `arguments`. One that never ends fails.
pub fn passes_alone(test: &str, arguments: &[&str]) -> bool {
    let program = env::current_exe().expect("find this test program");
    let mut child = Command::new(program)
        .args(arguments)
        .env(TEST, test)
        .spawn()
        .expect("start the test's own process");
    let by = Instant::now() + LIMIT;
    loop {
        match child.try_wait().expect("wait for the test's own process") {
            Some(status) => return status.success(),
            None if Instant::now() > by => {
                let _ = child.kill();
                let _ = child.wait();
                eprintln!("{test} never ended");
                return false;
            }
            None => thread::sleep(Duration::from_millis(50)),
        }
    }
}
