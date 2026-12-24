#![forbid(unsafe_code)]
// A release build is a window, not a console program.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "desktop")]
fn main() {
    if let Err(code) = draftyak_desktop::run() {
        eprintln!("{code}");
        std::process::exit(1);
    }
}

#[cfg(not(feature = "desktop"))]
fn main() {}
