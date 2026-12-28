use std::{ptr, slice, thread, time::Duration};

use windows_sys::Win32::Foundation::GlobalFree;
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows_sys::core::w;

use crate::PlatformError;

/// `CF_UNICODETEXT`.
const TEXT: u32 = 13;
/// One program at a time has the clipboard, and most keep it for a moment only.
const TRIES: u32 = 10;
const PAUSE: Duration = Duration::from_millis(30);

struct Opened;

impl Opened {
    #[allow(unsafe_code)]
    fn new() -> Result<Self, PlatformError> {
        for _ in 0..TRIES {
            // SAFETY: needs no window, because nothing here is made only when it is asked for.
            if unsafe { OpenClipboard(ptr::null_mut()) } != 0 {
                return Ok(Self);
            }
            thread::sleep(PAUSE);
        }
        Err(PlatformError::Unavailable)
    }
}

impl Drop for Opened {
    #[allow(unsafe_code)]
    fn drop(&mut self) {
        // SAFETY: this thread opened it.
        unsafe { CloseClipboard() };
    }
}

#[allow(unsafe_code)]
pub(super) fn text(longest: usize) -> Result<Option<String>, PlatformError> {
    let _opened = Opened::new()?;
    // SAFETY: only asks whether this format is there.
    if unsafe { IsClipboardFormatAvailable(TEXT) } == 0 {
        return Ok(None);
    }
    // SAFETY: the clipboard is open, and what it hands out stays its own until that ends.
    let memory = unsafe { GetClipboardData(TEXT) };
    if memory.is_null() {
        return Err(PlatformError::Unavailable);
    }
    // SAFETY: this format is always a block of global memory.
    let start = unsafe { GlobalLock(memory) }.cast::<u16>();
    if start.is_null() {
        return Err(PlatformError::Unavailable);
    }
    // SAFETY: the locked block has this many bytes, and only this process sees its copy of it.
    let units = unsafe { slice::from_raw_parts(start, GlobalSize(memory) / size_of::<u16>()) };
    let text = decode(units, longest);
    // SAFETY: locked above, and `units` isn't used any more.
    unsafe { GlobalUnlock(memory) };
    Ok(text)
}

/// The text up to its zero, which another program may have left out.
fn decode(units: &[u16], longest: usize) -> Option<String> {
    let end = units.iter().take(longest + 1).position(|unit| *unit == 0)?;
    let mut text = String::with_capacity(longest);
    for character in char::decode_utf16(units[..end].iter().copied()) {
        text.push(character.ok()?);
    }
    (text.len() <= longest).then_some(text)
}

#[allow(unsafe_code)]
pub(super) fn copy(text: &str) -> Result<(), PlatformError> {
    // Windows leaves everything that is copied together with this out of its history and off the
    // user's other computers.
    let name = w!("ExcludeClipboardContentFromMonitorProcessing");
    // SAFETY: the name ends with a zero.
    let private = unsafe { RegisterClipboardFormatW(name) };
    if private == 0 {
        return Err(PlatformError::Unavailable);
    }
    let units: Vec<u16> = text.encode_utf16().chain([0]).collect();
    let _opened = Opened::new()?;
    // SAFETY: the clipboard is open.
    if unsafe { EmptyClipboard() } == 0 {
        return Err(PlatformError::Unavailable);
    }
    put(private, &[0])?;
    put(TEXT, &units)
}

/// Needs the open clipboard.
#[allow(unsafe_code)]
fn put(format: u32, units: &[u16]) -> Result<(), PlatformError> {
    // SAFETY: the new block has room for all the units and is written before anybody else has it.
    let memory = unsafe {
        let memory = GlobalAlloc(GMEM_MOVEABLE, size_of_val(units));
        let start = GlobalLock(memory).cast::<u16>();
        if start.is_null() {
            GlobalFree(memory);
            return Err(PlatformError::Unavailable);
        }
        ptr::copy_nonoverlapping(units.as_ptr(), start, units.len());
        GlobalUnlock(memory);
        memory
    };
    // SAFETY: a block of global memory, which belongs to the system from here on if it takes it.
    if unsafe { SetClipboardData(format, memory) }.is_null() {
        // SAFETY: the system didn't take it.
        unsafe { GlobalFree(memory) };
        return Err(PlatformError::Unavailable);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::decode;

    #[test]
    fn a_text_ends_at_its_zero_and_within_its_limit() {
        let units = |text: &str| text.encode_utf16().collect::<Vec<_>>();
        for (text, longest, expected) in [
            ("\0", 4, Some("")),
            ("code\0", 4, Some("code")),
            ("code\0rest", 4, Some("code")),
            ("\u{1f511}\0", 4, Some("\u{1f511}")),
            ("", 4, None),
            ("code", 4, None),
            ("codes\0", 4, None),
            ("é\u{20ac}\0", 4, None),
        ] {
            assert_eq!(
                decode(&units(text), longest).as_deref(),
                expected,
                "{text:?}"
            );
        }
        assert_eq!(decode(&[0xd83d, 0], 4), None, "half a character");
    }
}
