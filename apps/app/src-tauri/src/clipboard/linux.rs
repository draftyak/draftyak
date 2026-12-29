//! GTK's clipboard, which works on X11 and, for the program whose window was just used, on Wayland.
//! It belongs to the main thread, so the answers come there too, and nothing here waits.

use std::{future::poll_fn, task::Poll};

use gtk::{gdk, glib::MainContext, prelude::*};
use tokio::sync::oneshot::Sender;
use zeroize::Zeroizing;

use super::Unavailable;

/// Closed as soon as nobody waits for the text any more.
pub type Asker = Sender<Option<Zeroizing<String>>>;

const PLAIN: u32 = 0;
const MARK: u32 = 1;

fn board() -> Option<gtk::Clipboard> {
    gtk::is_initialized_main_thread().then(|| gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD))
}

/// Gives `asker` the clipboard's text if it has at most `longest` bytes. Where the clipboard gives
/// this program none, a small window over `parent` takes one line, with `hint` above it. The answer
/// is `None` when the user calls that off.
pub fn text_or_ask(
    parent: Option<gtk::ApplicationWindow>,
    title: &'static str,
    hint: &'static str,
    longest: usize,
    asker: Asker,
) -> Result<(), Unavailable> {
    let board = board().ok_or(Unavailable)?;
    board.request_text(move |_, text| {
        if let Some(text) = text {
            let text = (text.len() <= longest).then(|| Zeroizing::new(text.to_owned()));
            let _ = asker.send(text);
        } else {
            MainContext::default().spawn_local(ask(parent, title, hint, longest, asker));
        }
    });
    Ok(())
}

/// Goes together with whoever asks, so that no window stays whose answer nobody takes.
async fn ask(
    parent: Option<gtk::ApplicationWindow>,
    title: &str,
    hint: &str,
    longest: usize,
    mut asker: Asker,
) {
    if asker.is_closed() {
        return;
    }
    let buttons = [
        ("Cancel", gtk::ResponseType::Cancel),
        ("Continue", gtk::ResponseType::Accept),
    ];
    let flags = gtk::DialogFlags::DESTROY_WITH_PARENT;
    let window = gtk::Dialog::with_buttons(Some(title), parent.as_ref(), flags, &buttons);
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
    window.show_all();
    window.present();
    let mut answered = window.run_future();
    let answer = poll_fn(|context| match asker.poll_closed(context) {
        Poll::Ready(()) => Poll::Ready(gtk::ResponseType::Cancel),
        Poll::Pending => answered.as_mut().poll(context),
    })
    .await;
    let taken = answer == gtk::ResponseType::Accept;
    let _ = asker.send(taken.then(|| Zeroizing::new(line.text().to_string())));
    window.close();
}

/// Replaces what the clipboard holds. KDE's history leaves out what has this mark. Other desktops
/// know none.
pub fn copy(text: String) -> Result<(), Unavailable> {
    let board = board().ok_or(Unavailable)?;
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
    copied.then_some(()).ok_or(Unavailable)
}
