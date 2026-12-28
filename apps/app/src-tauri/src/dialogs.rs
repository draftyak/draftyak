//! A file that the user chooses in the system's dialog: an existing one, its content, or where a new
//! one goes. No page and no log learns where it is.

use std::fs::{self, File};
use std::io::{ErrorKind, Read};
use std::path::Path;

use zeroize::Zeroizing;

#[cfg(feature = "desktop")]
pub mod native;

const UNREADABLE: &str = "CHOSEN_FILE_UNREADABLE";
const TOO_LARGE: &str = "CHOSEN_FILE_TOO_LARGE";

fn read(path: &Path, limit: usize) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    // Opening a pipe would wait for its other end.
    let regular = fs::metadata(path).is_ok_and(|found| found.is_file());
    if !regular {
        return Err(UNREADABLE);
    }
    let mut file = File::open(path).map_err(|_| UNREADABLE)?;
    // One byte of room shows that a file goes on. The buffer never moves, so no copy stays behind.
    let mut bytes = Zeroizing::new(vec![0u8; limit + 1]);
    let mut length = 0;
    loop {
        match file.read(&mut bytes[length..]) {
            Ok(0) => break,
            Ok(read) => length += read,
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => return Err(UNREADABLE),
        }
    }
    if length > limit {
        return Err(TOO_LARGE);
    }
    bytes.truncate(length);
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use std::{env, fs, process};

    use super::{TOO_LARGE, UNREADABLE, read};

    #[test]
    fn a_file_is_read_up_to_its_limit() {
        let directory = env::temp_dir().join(format!("draftyak-dialogs-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("client.json");
        fs::write(&path, b"dytest").unwrap();
        assert_eq!(read(&path, 6).unwrap().as_slice(), b"dytest");
        assert_eq!(read(&path, 5).unwrap_err(), TOO_LARGE);
        fs::write(&path, b"").unwrap();
        assert!(read(&path, 6).unwrap().is_empty());
        assert_eq!(read(&directory, 6).unwrap_err(), UNREADABLE);
        fs::remove_file(&path).unwrap();
        assert_eq!(read(&path, 6).unwrap_err(), UNREADABLE);
        fs::remove_dir(&directory).unwrap();
    }
}
