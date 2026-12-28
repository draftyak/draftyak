//! Opening a web address in the user's own browser.

#[cfg_attr(windows, path = "browser/windows.rs")]
#[cfg_attr(target_os = "macos", path = "browser/macos.rs")]
#[cfg_attr(target_os = "linux", path = "browser/linux.rs")]
#[cfg_attr(
    not(any(windows, target_os = "macos", target_os = "linux")),
    path = "browser/unsupported.rs"
)]
mod os;

/// Why the address didn't reach a browser.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpenError {
    /// The system names no program for web addresses.
    NoBrowser,
    /// The user called it off in a window of the system.
    Cancelled,
    /// The system might pass on only a part of it.
    TooLong,
    Failed,
}

/// Windows can cut an address of more than about 2,080 characters without a word, and the browser
/// then opens another page than the one that was asked for.
const MAX_ADDRESS: usize = if cfg!(windows) { 2_048 } else { 8_192 };

/// Asks the system to open `address` and waits for the answer. On Linux that can take two minutes,
/// so this isn't for the thread that draws the windows.
///
/// This app starts no program with the address. But Windows and most Linux desktops then start the
/// browser with it as an argument, and other programs can read that. So an address with a secret of
/// the app itself, such as the one that begins a sign-in, must not come here.
pub fn open(address: &str) -> Result<(), OpenError> {
    if !is_plain(address) {
        return Err(OpenError::Failed);
    }
    if address.len() > MAX_ADDRESS {
        return Err(OpenError::TooLong);
    }
    os::open(address)
}

/// An address that can't be taken for a file, a program or an option, and that stays one argument
/// even where a browser's registered command puts it between quotes.
fn is_plain(address: &str) -> bool {
    let rest = ["https://", "http://"]
        .iter()
        .find_map(|scheme| address.strip_prefix(scheme));
    rest.is_some_and(|rest| !rest.is_empty())
        && address
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && !br#""<>\^`{|}"#.contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::{MAX_ADDRESS, OpenError, is_plain, open};

    #[test]
    fn only_a_plain_web_address_reaches_the_system() {
        for address in [
            "https://a.example/",
            "http://a.example:8080/b?c=d&e='$(f);*!%22#g",
            "https://[2001:db8::1]/",
        ] {
            assert!(is_plain(address), "{address}");
        }
        for address in [
            "",
            "https://",
            "HTTPS://a.example/",
            "a.example",
            "calc.exe",
            "/usr/bin/true",
            r"\\server\share\a.exe",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ms-settings:about",
            "-incognito",
            "--help https://a.example/",
            " https://a.example/",
            "https://a.example/ --flag",
            "https://a.example/\n",
            "https://a.example/\0",
            "https://a.example/\" --flag",
            r"https://a.example\b",
            "https://a.example/`b`",
            "https://\u{430}.example/",
        ] {
            assert!(!is_plain(address), "{address:?}");
            assert_eq!(open(address), Err(OpenError::Failed));
        }
    }

    #[test]
    fn an_address_that_the_system_might_cut_never_reaches_it() {
        let start = "https://a.example/";
        let long = start.to_owned() + &"a".repeat(MAX_ADDRESS + 1 - start.len());
        assert_eq!(open(&long), Err(OpenError::TooLong));
    }
}
