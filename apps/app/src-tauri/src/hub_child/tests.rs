use super::*;
use std::cell::Cell;
use std::sync::atomic::{AtomicU32, Ordering};

static SEQUENCE: AtomicU32 = AtomicU32::new(0);

struct Installation(PathBuf);

impl Installation {
    fn new() -> Self {
        let installation = Self(std::env::temp_dir().join(format!(
            "DYTEST-installation-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        )));
        for file in [installation.node(), installation.entry()] {
            let folder = file.parent().expect("its folder");
            fs::create_dir_all(folder).expect("create an installation folder");
            fs::write(file, "DYTEST").expect("write an installed file");
        }
        installation
    }

    fn runtime(&self) -> PathBuf {
        self.0.join("hub-runtime")
    }

    fn node(&self) -> PathBuf {
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        self.runtime().join(name)
    }

    fn entry(&self) -> PathBuf {
        self.runtime().join("hub").join("hub.mjs")
    }

    fn launch(&self) -> io::Result<ContainedCommand> {
        HubLaunch::bundled(&self.0, &self.0, []).map(|launch| launch.command)
    }
}

impl Drop for Installation {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove the installation");
    }
}

fn pairs(variables: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
    variables
        .iter()
        .map(|(name, value)| (name.into(), value.into()))
        .collect()
}

fn data_directory() -> PathBuf {
    std::env::current_dir().expect("an absolute folder")
}

#[test]
fn only_the_listed_variables_and_the_data_directory_reach_the_hub() {
    let kept: Vec<_> = KEPT_VARIABLES
        .iter()
        .map(|name| (*name, "DYTEST"))
        .collect();
    let mut offered = kept.clone();
    offered.extend(
        [
            "PATH",
            "NODE_OPTIONS",
            "NODE_PATH",
            "NODE_EXTRA_CA_CERTS",
            "NODE_V8_COVERAGE",
            "OPENSSL_CONF",
            "DRAFTYAK_MASTER_KEY",
            "CREDENTIALS_DIRECTORY",
            "DRAFTYAK_DATA_DIR",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "XDG_CONFIG_DIRS",
            "TEMP_EXTRA",
            "HTTPS_PROXY",
            "",
        ]
        .map(|name| (name, "DYTEST-dropped")),
    );
    let mut expected = pairs(&kept);
    expected.push((DATA_DIRECTORY.into(), data_directory().into()));
    assert_eq!(scrubbed(pairs(&offered), &data_directory()), expected);
}

#[test]
fn variable_names_ignore_case_only_on_windows() {
    let offered = pairs(&[
        ("temp", "DYTEST"),
        ("SYSTEMROOT", "DYTEST"),
        ("path", "DYTEST"),
    ]);
    let kept = scrubbed(offered, &data_directory());
    let expected = if cfg!(windows) { 3 } else { 1 };
    assert_eq!(kept.len(), expected);
}

#[test]
fn a_launch_needs_real_files_and_an_absolute_data_directory() {
    let file = std::env::current_exe().expect("find this test program");
    let folder = file.parent().expect("its folder").to_owned();
    let missing = folder.join("DYTEST-missing");
    let start = |node: &Path, entry: &Path, data: &Path| {
        HubLaunch::new(node, entry, data, []).map(|launch| launch.command)
    };
    for (node, entry, data) in [
        (&missing, &file, &folder),
        (&file, &missing, &folder),
        (&folder, &file, &folder),
        (&file, &folder, &folder),
        (&file, &file, &PathBuf::from("data")),
    ] {
        assert!(start(node, entry, data).is_err());
    }
    let command = start(&file, &file, &folder).expect("a usable launch");
    let real = real_path(&file).expect("resolve the test program");
    assert_eq!(command.program, real);
    assert_eq!(
        command.arguments,
        ["--disable-sigusr1".into(), OsString::from(&real)]
    );
    assert_eq!(Some(command.directory.as_path()), real.parent());
    assert!(!real.as_os_str().as_encoded_bytes().starts_with(br"\\?\"));
}

#[test]
fn the_bundled_hub_needs_both_of_its_files() {
    let installation = Installation::new();
    let command = installation.launch().expect("both files are there");
    let real = |path: &Path| real_path(path).expect("resolve an installed file");
    assert_eq!(command.program, real(&installation.node()));
    assert_eq!(command.arguments[1], real(&installation.entry()));
    for file in [installation.node(), installation.entry()] {
        fs::remove_file(&file).expect("remove an installed file");
        let refused = installation.launch().err().expect("refuse the launch");
        assert_eq!(refused.kind(), ErrorKind::NotFound);
        fs::write(&file, "DYTEST").expect("put it back");
    }
}

#[test]
fn the_size_of_the_store_includes_its_log() {
    let installation = Installation::new();
    let launch = HubLaunch::bundled(&installation.0, &installation.0, []).expect("a launch");
    assert_eq!(launch.store_bytes(), 0);
    for (name, length, total) in [("draftyak.db", 300, 300), ("draftyak.db-wal", 20, 320)] {
        fs::write(installation.0.join(name), vec![0; length]).expect("write a store file");
        assert_eq!(launch.store_bytes(), total);
    }
}

#[cfg(unix)]
#[test]
fn a_link_in_the_bundled_hub_is_refused() {
    use std::os::unix::fs::symlink;
    let installation = Installation::new();
    let elsewhere = Installation::new();
    let beside = |file: &Path| file.with_extension("DYTEST");
    for (link, target) in [
        (installation.node(), elsewhere.node()),
        (installation.entry(), elsewhere.entry()),
        (installation.node(), beside(&installation.node())),
        (installation.entry(), beside(&installation.entry())),
        (
            installation.runtime().join("hub"),
            elsewhere.runtime().join("hub"),
        ),
        (installation.runtime(), elsewhere.runtime()),
    ] {
        let kept = installation.0.join("DYTEST-kept");
        fs::rename(&link, &kept).expect("move the installed file away");
        if !target.exists() {
            fs::write(&target, "DYTEST").expect("write the file beside it");
        }
        symlink(target, &link).expect("link to another file");
        let refused = installation.launch().err().expect("refuse the launch");
        assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        fs::remove_file(&link).expect("remove the link");
        fs::rename(&kept, &link).expect("put it back");
    }
    installation.launch().expect("without links it starts");
}

#[cfg(windows)]
#[test]
fn a_junction_in_the_bundled_hub_is_refused() {
    let installation = Installation::new();
    let elsewhere = Installation::new();
    for (junction, target) in [
        (
            installation.runtime().join("hub"),
            elsewhere.runtime().join("hub"),
        ),
        (installation.runtime(), elsewhere.runtime()),
    ] {
        let kept = installation.0.join("DYTEST-kept");
        fs::rename(&junction, &kept).expect("move the installed folder away");
        let made = std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .args([&junction, &target])
            .output()
            .expect("run mklink");
        assert!(made.status.success(), "{made:?}");
        let refused = installation.launch().err().expect("refuse the launch");
        assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        fs::remove_dir(&junction).expect("remove the junction");
        fs::rename(&kept, &junction).expect("put it back");
    }
    installation.launch().expect("without junctions it starts");
}

#[cfg(unix)]
#[test]
fn a_link_that_leads_to_the_whole_installation_is_followed() {
    let installation = Installation::new();
    let link = installation.0.with_extension("DYTEST-link");
    std::os::unix::fs::symlink(&installation.0, &link).expect("link to the installation");
    let launch = HubLaunch::bundled(&link, &installation.0, []);
    fs::remove_file(&link).expect("remove the link");
    let program = launch.expect("resolve the installation").command.program;
    assert_eq!(
        program,
        real_path(&installation.node()).expect("resolve Node")
    );
}

#[test]
fn only_the_last_fixed_code_that_is_no_remark_is_kept_of_the_log() {
    let long = format!("{}\n", "x".repeat(3 * MAX_LOG_LINE_BYTES as usize));
    let longest = "A".repeat(MAX_CODE_BYTES);
    for (log, code) in [
        ("", None),
        ("a line without a code\n", None),
        ("hub: KEY_REFUSED\n", Some("KEY_REFUSED")),
        ("hub: KEY_REFUSED", Some("KEY_REFUSED")),
        (
            "hub: FIRST\r\nother\nhub: SECOND_2\nmore\n",
            Some("SECOND_2"),
        ),
        ("hub: could not open C:\\Users\n", None),
        ("hub: \n", None),
        ("  hub: INDENTED\n", None),
        (
            "hub: TEMPORAL_MISSING\nhub: FIRST_RUN_RESTARTED\nhub: RECOVERY_CODE_IGNORED\n",
            None,
        ),
        (
            "hub: OPEN_REFUSED\nhub: RECOVERY_CODE_IGNORED\nhub: CONTROL_FOLDER\n",
            Some("OPEN_REFUSED"),
        ),
        (
            "hub: RECOVERY_CODE_REFUSED\n",
            Some("RECOVERY_CODE_REFUSED"),
        ),
        (format!("hub: {longest}\n").as_str(), Some(longest.as_str())),
        (format!("hub: {longest}A\n").as_str(), None),
        (format!("{long}hub: AFTER\n").as_str(), Some("AFTER")),
    ] {
        let read = read_code(log.as_bytes(), Instant::now);
        assert_eq!(read.as_deref(), code, "{log:?}");
    }
}

/// A log whose clock goes on by so many seconds before each line. An empty one is its end.
struct Slow<'a> {
    now: &'a Cell<Instant>,
    lines: std::slice::Iter<'a, (u64, &'a str)>,
}

impl Read for Slow<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let (seconds, line) = self.lines.next().expect("nobody reads past the end");
        self.now.set(self.now.get() + Duration::from_secs(*seconds));
        buffer[..line.len()].copy_from_slice(line.as_bytes());
        Ok(line.len())
    }
}

#[test]
fn a_code_counts_only_if_the_hub_ended_soon_after_it() {
    let failed = "hub: CHANNEL_FAILED\n";
    for (lines, code) in [
        (
            &[(60, "hub: UNEXPECTED_ERROR\n"), (11, "")][..],
            Some("UNEXPECTED_ERROR"),
        ),
        (&[(60, failed), (13, "")], None),
        (&[(60, failed), (9, "said by a package\n"), (9, "")], None),
        (
            &[(60, failed), (60, "hub: UNEXPECTED_ERROR\n"), (1, "")],
            Some("UNEXPECTED_ERROR"),
        ),
    ] {
        let now = Cell::new(Instant::now());
        let log = Slow {
            now: &now,
            lines: lines.iter(),
        };
        assert_eq!(read_code(log, || now.get()).as_deref(), code, "{lines:?}");
    }
}

/// By the hub's own code, so that a new one there fails here.
#[test]
fn every_code_that_the_hub_goes_on_after_is_a_remark() {
    let hub = include_str!("../../../../hub/src/lifecycle/desktop-hub.ts");
    let launch = include_str!("../../../../hub/src/lifecycle/preflight.ts");
    let said = hub.split(" say(\"").skip(1);
    let codes: Vec<_> = said
        .chain(launch.split("warning: \"").skip(1))
        .filter_map(|code| code.split('"').next())
        .collect();
    assert!(codes.contains(&"TEMPORAL_MISSING"), "{codes:?}");
    for code in codes {
        assert!(REMARKS.contains(&code.as_bytes()), "{code}");
    }
}
