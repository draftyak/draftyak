//! The `main` of a test program whose tests run a real event loop, which macOS allows only on a
//! program's first thread. The tests open windows, so like ignored ones they only run when asked:
//! `cargo test --features native-engine-tests --test <name> -- --ignored`.

use std::{env, process::ExitCode};

mod own_process;

pub fn run(tests: &[(&str, fn())]) -> ExitCode {
    if let Some(own) = own_process::own_test() {
        let test = tests.iter().find(|(name, _)| *name == own);
        test.expect("a test of this program").1();
        return ExitCode::SUCCESS;
    }
    let asked = |flag: &str| env::args().any(|argument| argument == flag);
    if asked("--list") {
        for (name, _) in tests {
            println!("{name}: test");
        }
        println!("\n{} tests, 0 benchmarks", tests.len());
        return ExitCode::SUCCESS;
    }
    println!("\nrunning {} tests", tests.len());
    if !asked("--ignored") && !asked("--include-ignored") {
        for (name, _) in tests {
            println!("test {name} ... ignored, opens windows on this desktop");
        }
        let ignored = tests.len();
        println!("\ntest result: ok. 0 passed; 0 failed; {ignored} ignored");
        return ExitCode::SUCCESS;
    }
    let mut failed = 0;
    for (name, _) in tests {
        let passed = own_process::passes_alone(name, &[]);
        failed += usize::from(!passed);
        println!("test {name} ... {}", if passed { "ok" } else { "FAILED" });
    }
    let passed = tests.len() - failed;
    let result = if failed == 0 { "ok" } else { "FAILED" };
    println!("\ntest result: {result}. {passed} passed; {failed} failed; 0 ignored");
    ExitCode::from(u8::from(failed > 0))
}
