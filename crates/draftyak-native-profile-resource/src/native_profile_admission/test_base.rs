use std::fs;
use std::path::PathBuf;

/// A folder of the user that only trusted accounts can change, unlike most temporary folders. It
/// is short, because the path of a socket in a test profile has to fit in about 100 bytes.
pub(crate) fn trusted_base() -> PathBuf {
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA").expect("local data folder of the user");
        let canonical = fs::canonicalize(local).expect("resolve the local data folder");
        let spelling = canonical.to_str().expect("Unicode local data folder");
        PathBuf::from(spelling.strip_prefix(r"\\?\").unwrap_or(spelling))
    }
    #[cfg(not(windows))]
    {
        let home = std::env::home_dir().expect("home folder of the user");
        fs::canonicalize(home).expect("resolve the home folder")
    }
}
