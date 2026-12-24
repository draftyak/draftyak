use std::{fs, path::Path};

use super::{
    Found, Place, Refused, desktop_entry, file::EntryFile, register, unregister, windows_command,
};
use crate::autostart::tests::Folder;

#[test]
fn the_windows_command_is_quoted_or_refused() {
    let command = |program: &str| windows_command(Path::new(program));
    for program in [
        r"C:\Program Files\DraftYak\draftyak-desktop.exe",
        r"d:\Büro & Söhne\it's (1) ^ !\draftyak-desktop.exe",
    ] {
        let expected = format!("\"{program}\" \"%1\"");
        assert_eq!(command(program).as_ref(), Ok(&expected));
        assert_eq!(command(&format!(r"\\?\{program}")), Ok(expected));
    }
    let long = |letters| format!(r"C:\{}\draftyak-desktop.exe", "a".repeat(letters));
    assert_eq!(command(&long(228)).unwrap().len(), 260);
    for refused in [
        "",
        "C:",
        "C",
        "é",
        "draftyak-desktop.exe",
        r"\Program Files\draftyak-desktop.exe",
        r"C:draftyak-desktop.exe",
        r"\\server\share\draftyak-desktop.exe",
        r"\\?\UNC\server\share\draftyak-desktop.exe",
        r"\\.\C:\draftyak-desktop.exe",
        "C:\\Draft\"Yak\\draftyak-desktop.exe",
        "C:\\Draft\nYak\\draftyak-desktop.exe",
        r"C:\100%1\draftyak-desktop.exe",
        r"C:\%USERPROFILE%\draftyak-desktop.exe",
        &long(229),
    ] {
        assert_eq!(command(refused), Err(Refused::Path), "{refused}");
    }
}

#[test]
fn the_linux_entry_takes_one_link_and_no_path_that_ends_with_the_app() {
    let entry = |program: &str| desktop_entry(Path::new(program));
    assert_eq!(
        entry("/usr/bin/draftyak-desktop").unwrap(),
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName=DraftYak\nNoDisplay=true\n\
         Exec=\"/usr/bin/draftyak-desktop\" %u\nTerminal=false\n\
         MimeType=x-scheme-handler/draftyak;\nX-DraftYak-Owner=com.draftyak.client\n"
    );
    let odd = entry("/opt/a b/$x`\"\\100%u/draftyak").unwrap();
    assert!(
        odd.contains(r#"Exec="/opt/a b/\\$x\\`\\"\\\\100%%u/draftyak" %u"#),
        "{odd}"
    );
    for refused in [
        "",
        "draftyak",
        "/opt/a\nExec=evil/draftyak",
        "/tmp/.mount_DraftYhXx/usr/bin/draftyak-desktop",
    ] {
        assert_eq!(entry(refused), Err(Refused::Path), "{refused}");
    }
}

#[test]
fn an_entry_file_of_another_program_is_never_changed() {
    let folder = Folder::new();
    let path = folder.join("applications").join("links.desktop");
    let at = |program: &str| {
        let content = desktop_entry(Path::new(program)).unwrap();
        EntryFile::new(path.clone(), content)
    };
    let ours = at("/usr/bin/draftyak-desktop");
    assert_eq!(ours.found().unwrap(), Found::Nobody);
    assert_eq!(unregister(&ours), Ok(()), "nothing to remove");
    assert_eq!(register(&ours), Ok(()), "with its folder");
    assert_eq!(ours.found().unwrap(), Found::Current);

    let moved = at("/opt/draftyak/draftyak-desktop");
    assert_eq!(moved.found().unwrap(), Found::Outdated);
    assert_eq!(register(&moved), Ok(()));
    assert_eq!(moved.found().unwrap(), Found::Current);
    // The uninstaller knows no path.
    let uninstaller = EntryFile::new(path.clone(), String::new());
    assert_eq!(unregister(&uninstaller), Ok(()));
    assert!(!path.exists());

    let foreign = "[Desktop Entry]\nExec=other %u\nMimeType=x-scheme-handler/draftyak;\n";
    fs::write(&path, foreign).unwrap();
    assert_eq!(register(&ours), Err(Refused::Foreign));
    assert_eq!(unregister(&ours), Ok(()));
    assert_eq!(unregister(&uninstaller), Ok(()));
    assert_eq!(fs::read_to_string(&path).unwrap(), foreign);

    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert_eq!(register(&ours), Err(Refused::Unavailable));
}

#[cfg(windows)]
#[test]
fn a_registry_key_of_another_program_is_never_changed() {
    use winreg::HKCU;

    use super::registry::ClassKey;

    struct Root(String);
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = HKCU.delete_subkey_all(&self.0);
        }
    }
    let root = Root(format!(
        r"Software\DraftYak links test {}",
        std::process::id()
    ));
    let path = format!(r"{}\draftyak", root.0);
    let nowhere = r"Software\Classes\draftyak-test-that-nobody-has";
    let at = |program: &str, computer: &str| {
        let command = windows_command(Path::new(program)).unwrap();
        ClassKey::at(&path, computer, command)
    };
    let command = || {
        let key = HKCU.open_subkey(format!(r"{path}\shell\open\command"));
        key.unwrap().get_value::<String, _>("").unwrap()
    };
    let ours = at(r"C:\Program Files\DraftYak\draftyak-desktop.exe", nowhere);
    assert_eq!(ours.found().unwrap(), Found::Nobody);
    assert_eq!(unregister(&ours), Ok(()), "nothing to remove");
    assert_eq!(register(&ours), Ok(()));
    assert_eq!(ours.found().unwrap(), Found::Current);
    assert_eq!(
        command(),
        r#""C:\Program Files\DraftYak\draftyak-desktop.exe" "%1""#
    );
    let key = HKCU.create_subkey(&path).unwrap().0;
    assert_eq!(key.get_value::<String, _>("URL Protocol").unwrap(), "");

    // Broken off before its command was written.
    HKCU.delete_subkey_all(format!(r"{path}\shell")).unwrap();
    assert_eq!(ours.found().unwrap(), Found::Outdated);
    assert_eq!(register(&ours), Ok(()));
    let moved = at(r"D:\DraftYak\draftyak-desktop.exe", nowhere);
    assert_eq!(moved.found().unwrap(), Found::Outdated);
    assert_eq!(register(&moved), Ok(()));
    assert_eq!(command(), r#""D:\DraftYak\draftyak-desktop.exe" "%1""#);

    // Every Windows has a program for the whole computer behind this one.
    let hiding = at(
        r"D:\DraftYak\draftyak-desktop.exe",
        r"Software\Classes\ms-settings",
    );
    assert_eq!(hiding.found().unwrap(), Found::Current);
    assert_eq!(unregister(&hiding), Ok(()));
    assert_eq!(hiding.found().unwrap(), Found::Foreign);
    assert_eq!(register(&hiding), Err(Refused::Foreign));
    assert!(HKCU.open_subkey(&path).is_err());

    assert_eq!(register(&moved), Ok(()));
    let uninstaller = ClassKey::at(&path, nowhere, String::new());
    assert_eq!(unregister(&uninstaller), Ok(()));
    assert!(HKCU.open_subkey(&path).is_err());

    let foreign = HKCU.create_subkey(format!(r"{path}\shell\open\command"));
    foreign.unwrap().0.set_value("", &"other.exe %1").unwrap();
    assert_eq!(register(&ours), Err(Refused::Foreign));
    assert_eq!(unregister(&ours), Ok(()));
    assert_eq!(unregister(&uninstaller), Ok(()));
    assert_eq!(command(), "other.exe %1");
}
