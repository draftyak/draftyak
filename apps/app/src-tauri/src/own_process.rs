//! A process of its own for a test of this library with a real event loop.

#[path = "../tests/engine/own_process.rs"]
mod again;

use std::thread;

pub(crate) fn in_own_process(test: impl FnOnce()) {
    let thread = thread::current();
    let name = thread.name().filter(|name| name.contains("::"));
    let name = name.expect("a test runs in a thread with its name");
    if again::own_test().as_deref() == Some(name) {
        return test();
    }
    let only = ["--exact", name, "--include-ignored", "--nocapture"];
    assert!(
        again::passes_alone(name, &only),
        "{name} in its own process"
    );
}
