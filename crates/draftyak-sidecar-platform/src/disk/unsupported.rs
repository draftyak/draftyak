use std::io::{self, ErrorKind};
use std::path::Path;

pub(super) fn place(_from: &Path, _to: &Path, _replace: bool) -> io::Result<()> {
    Err(ErrorKind::Unsupported.into())
}

pub(super) fn mark(_: &Path) -> io::Result<()> {
    Err(ErrorKind::Unsupported.into())
}
