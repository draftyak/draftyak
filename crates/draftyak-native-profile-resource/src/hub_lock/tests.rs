use super::hub_is_gone;
use crate::native_profile_admission::test_base::trusted_base;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::{env, fs};

const HELD: &str = "DYTEST_HELD_LOCK";

struct Data(PathBuf);

impl Data {
    fn new(name: &str) -> Self {
        let folder = trusted_base().join(format!("DYTEST-hub-lock-{}-{name}", std::process::id()));
        fs::create_dir(&folder).expect("create the data folder");
        Self(folder)
    }

    fn lock(&self) -> PathBuf {
        self.0.join("run").join("hub.lock")
    }
}

impl Drop for Data {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove the data folder");
    }
}

/// Holds the file as SQLite does, which a process can't see of its own locks.
fn hold(lock: &Path) -> fs::File {
    let file = fs::File::options()
        .read(true)
        .write(true)
        .open(lock)
        .expect("open the lock");
    #[cfg(unix)]
    rustix::fs::fcntl_lock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
        .expect("take the lock");
    file
}

#[test]
fn a_hub_holds_its_data_until_its_process_is_gone() {
    if let Some(lock) = env::var_os(HELD) {
        let _file = hold(Path::new(&lock));
        std::io::stdout().write_all(b"held").expect("say so");
        std::io::stdout().flush().expect("say so");
        let _ = std::io::stdin().read(&mut [0]);
        return;
    }
    let data = Data::new("held");
    assert!(hub_is_gone(&data.0).expect("a folder without a hub"));
    fs::create_dir(data.0.join("run")).expect("create the hub's folder");
    fs::write(data.lock(), "").expect("create the lock");
    assert!(hub_is_gone(&data.0).expect("a hub that ended"));

    let mut hub = Command::new(env::current_exe().expect("find this test program"))
        .args(["--exact", "--nocapture"])
        .arg("hub_lock::tests::a_hub_holds_its_data_until_its_process_is_gone")
        .env(HELD, data.lock())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start the hub");
    let mut said = Vec::new();
    let mut output = hub.stdout.take().expect("the hub's output");
    while !said.ends_with(b"held") {
        let mut byte = [0];
        output
            .read_exact(&mut byte)
            .expect("the hub takes the lock");
        said.extend(byte);
    }
    let while_it_runs = [(); 2].map(|()| hub_is_gone(&data.0).ok());
    hub.kill().expect("end the hub");
    hub.wait().expect("the hub is gone");
    assert_eq!(while_it_runs, [Some(false); 2]);
    assert!(hub_is_gone(&data.0).expect("the hub is gone"));
    assert_eq!(fs::read(data.lock()).expect("the lock stays"), b"");
}

#[test]
fn something_else_in_the_place_of_the_lock_is_no_answer() {
    let data = Data::new("other");
    fs::create_dir_all(data.lock()).expect("create a folder in its place");
    assert!(hub_is_gone(&data.0).is_err());
}
