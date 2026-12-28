//! GTK's clipboard, which works on X11 and, for the program whose window was just used, on Wayland.
//! It belongs to the main thread, so the answers come there too, and nothing here waits.

use std::cell::Cell;

use gtk::{gdk, prelude::*};

use crate::PlatformError;

const PLAIN: u32 = 0;
const MARK: u32 = 1;

fn board() -> Option<gtk::Clipboard> {
    gtk::is_initialized_main_thread().then(|| gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD))
}

/// Gives `answer` the clipboard's text if it has at most `longest` bytes. Where the clipboard gives
/// this program none, a small window of GTK's own takes one line, with `hint` above it. The answer
/// is `None` when the user calls that off.
pub fn text_or_ask(
    title: &'static str,
    hint: &'static str,
    longest: usize,
    answer: impl FnOnce(Option<String>) + 'static,
) -> Result<(), PlatformError> {
    let board = board().ok_or(PlatformError::Unavailable)?;
    board.request_text(move |_, text| match text {
        Some(text) => answer((text.len() <= longest).then(|| text.to_owned())),
        None => ask(title, hint, longest, answer),
    });
    Ok(())
}

fn ask(title: &str, hint: &str, longest: usize, answer: impl FnOnce(Option<String>) + 'static) {
    let buttons = [
        ("Cancel", gtk::ResponseType::Cancel),
        ("Continue", gtk::ResponseType::Accept),
    ];
    let flags = gtk::DialogFlags::empty();
    let window = gtk::Dialog::with_buttons(Some(title), None::<&gtk::Window>, flags, &buttons);
    window.set_default_response(gtk::ResponseType::Accept);
    let line = gtk::Entry::new();
    line.set_max_length(i32::try_from(longest).unwrap_or(i32::MAX));
    line.set_width_chars(48);
    line.set_activates_default(true);
    // Screen readers say the label together with its line.
    let label = gtk::Label::new(Some(hint));
    label.set_mnemonic_widget(Some(&line));
    window.content_area().add(&label);
    window.content_area().add(&line);
    let answer = Cell::new(Some(answer));
    window.connect_response(move |window, response| {
        // Closing the window comes here once more.
        let Some(answer) = answer.take() else {
            return;
        };
        let taken = response == gtk::ResponseType::Accept;
        answer(taken.then(|| line.text().to_string()));
        if response != gtk::ResponseType::DeleteEvent {
            window.close();
        }
    });
    window.show_all();
    window.present();
}

/// Replaces what the clipboard holds. KDE's history leaves out what has this mark. Other desktops
/// know none.
pub fn copy(text: String) -> Result<(), PlatformError> {
    let board = board().ok_or(PlatformError::Unavailable)?;
    let targets = [
        ("UTF8_STRING", PLAIN),
        ("text/plain;charset=utf-8", PLAIN),
        ("x-kde-passwordManagerHint", MARK),
    ]
    .map(|(name, info)| gtk::TargetEntry::new(name, gtk::TargetFlags::empty(), info));
    let copied = board.set_with_data(&targets, move |_, wanted, info| {
        if info == MARK {
            wanted.set(&wanted.target(), 8, b"secret");
        } else {
            wanted.set_text(&text);
        }
    });
    copied.then_some(()).ok_or(PlatformError::Unavailable)
}
