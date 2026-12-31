use std::ffi::OsString;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use super::entry::{
    Target, desktop_entry, desktop_entry_is_off, launch_agent, launch_agent_is_off, run_value,
};
use super::file::EntryFile;
use super::launch::{How, LaunchError, split};
use super::{AUTOSTART_UNAVAILABLE, Autostart, Blocked, Entry, Registrar};

/// A folder of this test alone, removed with it.
pub(crate) struct Folder(PathBuf);

impl Folder {
    pub fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let name = format!(
            "draftyak-autostart-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        );
        let folder = std::env::temp_dir().join(name);
        fs::create_dir_all(&folder).unwrap();
        Self(folder)
    }

    pub fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    /// A file, so nothing can be created below it.
    pub fn no_folder(&self) -> PathBuf {
        let path = self.join("file");
        fs::write(&path, "").unwrap();
        path
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct State {
    entry: Result<Entry, &'static str>,
    calls: Vec<&'static str>,
}

#[derive(Clone)]
pub(crate) struct Fake(Arc<Mutex<State>>);

impl Fake {
    pub fn new(entry: Entry) -> Self {
        Self(Arc::new(Mutex::new(State {
            entry: Ok(entry),
            calls: Vec::new(),
        })))
    }

    fn set(&self, entry: Result<Entry, &'static str>) {
        self.0.lock().unwrap().entry = entry;
    }

    pub fn calls(&self) -> Vec<&'static str> {
        std::mem::take(&mut self.0.lock().unwrap().calls)
    }
}

impl Registrar for Fake {
    fn entry(&self) -> Result<Entry, &'static str> {
        self.0.lock().unwrap().entry
    }

    fn write(&self) -> Result<(), &'static str> {
        let mut state = self.0.lock().unwrap();
        state.calls.push("write");
        if state.entry != Ok(Entry::Off) {
            state.entry = Ok(Entry::On);
        }
        Ok(())
    }

    fn allow(&self) -> Result<(), &'static str> {
        let mut state = self.0.lock().unwrap();
        state.calls.push("allow");
        state.entry = Ok(Entry::On);
        Ok(())
    }

    fn remove(&self) -> Result<(), &'static str> {
        let mut state = self.0.lock().unwrap();
        state.calls.push("remove");
        state.entry = Ok(Entry::Missing);
        Ok(())
    }
}

pub(crate) fn autostart(entry: Entry) -> (Autostart, Fake, Folder) {
    let (fake, folder) = (Fake::new(entry), Folder::new());
    let autostart = Autostart::new(Ok(Box::new(fake.clone())), folder.join("chosen"));
    (autostart, fake, folder)
}

#[test]
fn the_first_hub_turns_it_on_once_and_the_users_choice_stays() {
    let (autostart, fake, _folder) = autostart(Entry::Missing);
    for _ in 0..2 {
        assert_eq!(autostart.started(false), Ok(()));
    }
    assert!(fake.calls().is_empty(), "no hub runs here yet");
    assert_eq!(autostart.started(true), Ok(()));
    assert_eq!(fake.calls(), ["write"], "nothing in the system's settings");
    assert!(autostart.shown().on);

    assert_eq!(autostart.choose(false), Ok(()));
    assert_eq!(fake.calls(), ["remove"]);
    assert!(!autostart.shown().on);
    assert_eq!(autostart.started(true), Ok(()));
    assert!(fake.calls().is_empty(), "off stays off");

    assert_eq!(autostart.choose(true), Ok(()));
    assert_eq!(fake.calls(), ["write", "allow"]);
}

#[test]
fn opting_out_before_the_first_hub_also_counts() {
    let (autostart, fake, _folder) = autostart(Entry::Missing);
    assert_eq!(autostart.choose(false), Ok(()));
    fake.calls();
    assert_eq!(autostart.started(true), Ok(()));
    assert!(fake.calls().is_empty());
}

#[test]
fn an_entry_switched_off_in_the_systems_settings_is_left_alone() {
    let (autostart, fake, _folder) = autostart(Entry::Off);
    for _ in 0..2 {
        assert_eq!(autostart.started(true), Ok(()));
    }
    assert!(!autostart.shown().on);
    // The system's own record can go away later; the default is still not applied again.
    fake.set(Ok(Entry::Missing));
    assert_eq!(autostart.started(true), Ok(()));
    assert!(fake.calls().is_empty());
}

#[test]
fn an_entry_for_an_earlier_place_is_updated() {
    let (autostart, fake, _folder) = autostart(Entry::Outdated);
    assert!(autostart.shown().on);
    assert_eq!(autostart.started(false), Ok(()));
    assert_eq!(fake.calls(), ["write"]);
}

#[test]
fn where_the_entry_must_not_be_touched_nothing_is_written_and_the_tray_says_why() {
    let mut texts = std::collections::BTreeSet::new();
    for blocked in [
        Blocked::Elevated,
        Blocked::Translocated,
        Blocked::Path,
        Blocked::Development,
    ] {
        let folder = Folder::new();
        let autostart = Autostart::new(Err(blocked), folder.join("chosen"));
        assert_eq!(autostart.started(true), Ok(()));
        for on in [true, false] {
            assert_eq!(autostart.choose(on), Err(blocked.code()));
        }
        let shown = autostart.shown();
        assert!(!shown.enabled && !shown.on);
        assert!(texts.insert(shown.text));
        assert!(
            !folder.join("chosen").exists(),
            "a later start from the right place still applies the default"
        );
    }
}

#[test]
fn the_first_choice_can_come_before_a_hub_made_the_folder() {
    for on in [true, false] {
        let folder = Folder::new();
        let profile = folder.join("base").join("draftyak");
        let fake = Fake::new(Entry::Missing);
        let autostart = Autostart::new(Ok(Box::new(fake.clone())), profile.join("chosen"));
        assert_eq!(autostart.choose(on), Ok(()));
        let did: &[_] = if on { &["write", "allow"] } else { &["remove"] };
        assert_eq!(fake.calls(), did);
        assert_eq!(autostart.started(true), Ok(()));
        assert!(fake.calls().is_empty(), "the default undid a choice");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&profile).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
    }
}

#[test]
fn without_a_place_to_note_the_choice_or_a_readable_entry_nothing_is_turned_on() {
    let folder = Folder::new();
    let fake = Fake::new(Entry::Missing);
    let nowhere = Autostart::new(
        Ok(Box::new(fake.clone())),
        folder.no_folder().join("chosen"),
    );
    // Only Windows says that the note is missing. The others can't tell, which counts as chosen.
    let told = cfg!(windows);
    assert_eq!(nowhere.started(true).is_err(), told);
    assert_eq!(nowhere.choose(true), Err(AUTOSTART_UNAVAILABLE));
    let unreadable = Autostart::new(Ok(Box::new(fake.clone())), folder.join("chosen"));
    fake.set(Err(AUTOSTART_UNAVAILABLE));
    assert_eq!(unreadable.started(true), Err(AUTOSTART_UNAVAILABLE));
    assert!(!unreadable.shown().enabled);
    assert!(fake.calls().is_empty());
}

fn target(program: &str, profile: Option<&str>) -> Target {
    Target {
        identifier: match profile {
            Some(profile) => format!("com.draftyak.client.{profile}"),
            None => "com.draftyak.client".into(),
        },
        application: "com.draftyak.client".into(),
        program: program.into(),
        profile: profile.map(str::to_owned),
    }
}

#[test]
fn the_windows_command_quotes_its_path_and_names_the_profile() {
    let path = r"C:\Program Files\DraftYak\draftyak-desktop.exe";
    assert_eq!(
        run_value(&target(path, None)).unwrap(),
        r#""C:\Program Files\DraftYak\draftyak-desktop.exe" --minimized"#
    );
    assert_eq!(
        run_value(&target(&format!(r"\\?\{path}"), Some("work"))).unwrap(),
        r#""C:\Program Files\DraftYak\draftyak-desktop.exe" --profile work --minimized"#
    );
    // The longest command Windows documents for a Run value has 260 characters.
    let long = |letters| format!(r"C:\{}\draftyak-desktop.exe", "a".repeat(letters));
    let longest = run_value(&target(&long(222), None)).unwrap();
    assert_eq!(longest.len(), 260);
    for refused in [
        "draftyak-desktop.exe",
        "C:draftyak-desktop.exe",
        "/usr/bin/draftyak-desktop",
        "C:\\Draft\"Yak\\draftyak-desktop.exe",
        "C:\\Draft\nYak\\draftyak-desktop.exe",
        r"\\?\UNC\server\share\draftyak-desktop.exe",
        &long(223),
    ] {
        assert_eq!(run_value(&target(refused, None)), Err(Blocked::Path));
    }
}

#[test]
fn the_linux_entry_quotes_every_argument() {
    assert_eq!(
        desktop_entry(&target("/usr/bin/draftyak-desktop", Some("work"))).unwrap(),
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName=DraftYak (work)\n\
         Exec=\"/usr/bin/draftyak-desktop\" \"--profile\" \"work\" \"--minimized\"\n\
         Terminal=false\nX-GNOME-Autostart-enabled=true\n"
    );
    let odd = desktop_entry(&target("/opt/a b/$x`\"\\100%/draftyak", None)).unwrap();
    assert!(
        odd.contains(r#"Exec="/opt/a b/\\$x\\`\\"\\\\100%%/draftyak" "--minimized""#),
        "{odd}"
    );
    for refused in [
        "/opt/a\nExec=evil/draftyak",
        "draftyak-desktop",
        r"C:\Program Files\DraftYak\draftyak-desktop.exe",
    ] {
        assert_eq!(desktop_entry(&target(refused, None)), Err(Blocked::Path));
    }
}

#[test]
fn a_hidden_or_disabled_desktop_entry_is_off() {
    let ours = desktop_entry(&target("/usr/bin/draftyak-desktop", None)).unwrap();
    assert!(!desktop_entry_is_off(&ours));
    for off in [
        format!("{ours}Hidden=true\n"),
        format!("{ours}Hidden = true"),
        ours.replace("Autostart-enabled=true", "Autostart-enabled=false"),
        "# note\n[Desktop Entry]\nHidden=true\n".into(),
    ] {
        assert!(desktop_entry_is_off(&off), "{off}");
    }
    for on in [
        String::new(),
        "Hidden=true\n[Desktop Entry]\n".into(),
        format!("{ours}Hidden=false\n"),
        format!("{ours}#Hidden=true\n"),
        format!("{ours}[Desktop Action x]\nHidden=true\n"),
    ] {
        assert!(!desktop_entry_is_off(&on), "{on}");
    }
}

#[test]
fn the_mac_agent_escapes_its_path_and_is_refused_while_translocated() {
    let agent = launch_agent(&target("/Applications/A & <B>.app/x", Some("work"))).unwrap();
    for part in [
        "<key>Label</key>\n<string>com.draftyak.client.work</string>",
        "<key>AssociatedBundleIdentifiers</key>\n<string>com.draftyak.client</string>",
        "<array>\n<string>/Applications/A &amp; &lt;B&gt;.app/x</string>\n\
         <string>--profile</string>\n<string>work</string>\n\
         <string>--minimized</string>\n</array>",
        "<key>RunAtLoad</key>\n<true/>",
    ] {
        assert!(agent.contains(part), "{part} in {agent}");
    }
    assert!(!launch_agent_is_off(&agent));
    let off = agent.replace("<dict>", "<dict>\n<key>Disabled</key>\n<true/>");
    assert!(launch_agent_is_off(&off));
    let moved = "/private/var/folders/x/T/AppTranslocation/1-2/d/DraftYak.app/Contents/MacOS/x";
    assert_eq!(
        launch_agent(&target(moved, None)),
        Err(Blocked::Translocated)
    );
}

#[test]
fn an_entry_file_is_written_whole_and_read_back() {
    let folder = Folder::new();
    let path = folder.join("autostart").join("com.draftyak.client.desktop");
    let entry = |program: &str| {
        let content = desktop_entry(&target(program, None)).unwrap();
        EntryFile::new(path.clone(), content, desktop_entry_is_off)
    };
    let file = entry("/usr/bin/draftyak-desktop");
    assert_eq!(file.entry(), Ok(Entry::Missing));
    assert_eq!(file.remove(), Ok(()), "nothing to remove");
    assert_eq!(file.write(), Ok(()), "with its folder");
    assert_eq!(file.entry(), Ok(Entry::On));
    assert_eq!(entry("/opt/draftyak").entry(), Ok(Entry::Outdated));

    let mut hidden = fs::read_to_string(&path).unwrap();
    hidden.push_str("Hidden=true\n");
    fs::write(&path, hidden).unwrap();
    assert_eq!(file.entry(), Ok(Entry::Off));
    fs::write(&path, vec![0xff; 100_000]).unwrap();
    assert_eq!(file.entry(), Ok(Entry::Outdated));

    assert_eq!(file.write(), Ok(()));
    assert_eq!(file.entry(), Ok(Entry::On));
    let left: Vec<_> = fs::read_dir(folder.join("autostart")).unwrap().collect();
    assert_eq!(left.len(), 1, "no draft stays behind");
    assert_eq!(file.remove(), Ok(()));
    assert_eq!(file.entry(), Ok(Entry::Missing));

    fs::create_dir(&path).unwrap();
    assert_eq!(file.entry(), Err(AUTOSTART_UNAVAILABLE));
    assert_eq!(file.write(), Err(AUTOSTART_UNAVAILABLE));
}

#[cfg(windows)]
#[test]
fn the_run_value_follows_task_manager_and_leaves_other_programs_alone() {
    use winreg::enums::{KEY_ALL_ACCESS, REG_BINARY};
    use winreg::{HKCU, RegValue};

    use super::registry::RunValue;

    struct Root(String);
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = HKCU.delete_subkey_all(&self.0);
        }
    }
    let root = Root(format!(r"Software\DraftYak test {}", std::process::id()));
    let name = "com.draftyak.client.work";
    let value = |command: &str| RunValue::under(&root.0, name.into(), command.into());
    let ours = value("\"C:\\a.exe\" --minimized");
    assert_eq!(ours.entry(), Ok(Entry::Missing));
    assert_eq!(ours.remove(), Ok(()), "nothing to remove");
    assert_eq!(ours.write(), Ok(()));
    assert_eq!(ours.entry(), Ok(Entry::On));
    assert_eq!(value("\"C:\\b.exe\"").entry(), Ok(Entry::Outdated));

    let key = |path: &str| {
        let (key, _) = HKCU
            .create_subkey_with_flags(format!(r"{}\{path}", root.0), KEY_ALL_ACCESS)
            .unwrap();
        key
    };
    let (run, approved) = (key("Run"), key(r"Explorer\StartupApproved\Run"));
    run.set_value("other", &"other.exe").unwrap();
    let note = |state: u8| {
        let mut bytes = vec![0; 12];
        bytes[0] = state;
        let note = RegValue {
            bytes: bytes.into(),
            vtype: REG_BINARY,
        };
        approved.set_raw_value(name, &note).unwrap();
        approved.set_raw_value("other", &note).unwrap();
    };
    for (state, entry) in [
        (2, Entry::On),
        (3, Entry::Off),
        (6, Entry::On),
        (7, Entry::Off),
    ] {
        note(state);
        assert_eq!(ours.entry(), Ok(entry), "{state}");
    }
    assert_eq!(ours.write(), Ok(()));
    assert_eq!(ours.entry(), Ok(Entry::Off), "writing doesn't switch it on");
    assert_eq!(ours.allow(), Ok(()));
    assert_eq!(ours.entry(), Ok(Entry::On));
    note(3);
    assert_eq!(ours.remove(), Ok(()));
    assert_eq!(ours.entry(), Ok(Entry::Missing));
    assert!(approved.get_raw_value(name).is_err());
    assert!(approved.get_raw_value("other").is_ok());
    assert_eq!(run.get_value::<String, _>("other").unwrap(), "other.exe");

    run.set_value(name, &7u32).unwrap();
    assert_eq!(ours.entry(), Ok(Entry::Outdated), "not a command");
}

#[test]
fn the_apps_own_flags_are_taken_out_and_the_rest_is_the_profiles() {
    let split = |arguments: &[&str]| split(arguments.iter().map(OsString::from));
    let rest = |arguments: &[&str]| arguments.iter().map(OsString::from).collect::<Vec<_>>();
    assert_eq!(split(&[]), Ok((How::Normally, Vec::new())));
    assert_eq!(
        split(&["--profile", "work", "--minimized"]),
        Ok((How::Minimized, rest(&["--profile", "work"])))
    );
    assert_eq!(
        split(&["--shutdown-hub", "--profile", "work"]),
        Ok((How::ShutdownHub, rest(&["--profile", "work"])))
    );
    assert_eq!(
        split(&["--profile", "--minimized"]),
        Ok((How::Minimized, rest(&["--profile"]))),
        "a profile without a name, which the profile's check refuses"
    );
    assert_eq!(
        split(&["--Minimized", "--minimized=1"]),
        Ok((How::Normally, rest(&["--Minimized", "--minimized=1"])))
    );
    // Whoever writes a link can end it with a quote and add more arguments.
    let link = "draftyak://pair#draftyak-pair:v1:RFlURVNU";
    assert_eq!(
        split(&["--minimized", link]),
        Ok((How::Minimized, rest(&[link])))
    );
    for refused in [
        [link, "--shutdown-hub"],
        ["draftyak:", "--minimized"],
        ["--minimized", "--minimized"],
        ["--minimized", "--shutdown-hub"],
        ["--shutdown-hub", "--shutdown-hub"],
    ] {
        assert_eq!(split(&refused), Err(LaunchError));
    }
}
