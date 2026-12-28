//! The dialog itself, which needs a window and the system's main thread.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use draftyak_sidecar_platform::{
    PlatformError,
    files::{self, Choice, Dialog, NewFile, Question},
};
use tauri::{Runtime, WebviewWindow, async_runtime};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::{UNREADABLE, read};

/// The system shows no dialog, or one is open already.
pub(crate) const DIALOG_UNAVAILABLE: &str = "FILE_DIALOG_UNAVAILABLE";

/// The content of the file that the user chooses, up to `limit` bytes, or `None` if they choose
/// none. The dialog belongs to `window` and closes once nobody waits for its answer.
pub async fn read_chosen<R: Runtime>(
    window: &WebviewWindow<R>,
    question: Question,
    limit: usize,
) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
    let Some(path) = choose_existing(window, question).await? else {
        return Ok(None);
    };
    async_runtime::spawn_blocking(move || read(&path, limit))
        .await
        .unwrap_or(Err(UNREADABLE))
        .map(Some)
}

/// Where the file is that the user chooses, for a part of the app that hands it on. The dialog behaves
/// as for [`read_chosen`].
pub async fn choose_existing<R: Runtime>(
    window: &WebviewWindow<R>,
    question: Question,
) -> Result<Option<PathBuf>, &'static str> {
    let show = move |owner, answer: Answer| files::choose(owner, question, answer);
    chosen(window, show).await
}

/// Where the user wants a new file, or `None` if they want none. The dialog begins with `name`,
/// belongs to `window` and closes once nobody waits for its answer. It makes nothing.
pub async fn choose_new<R: Runtime>(
    window: &WebviewWindow<R>,
    question: NewFile,
    name: String,
) -> Result<Option<PathBuf>, &'static str> {
    let show = move |owner, answer: Answer| files::save(owner, question, name, answer);
    chosen(window, show).await
}

type Answer = Box<dyn FnOnce(Choice) + Send>;

/// The answer of the dialog that `show` opens.
async fn chosen<R: Runtime>(
    window: &WebviewWindow<R>,
    show: impl FnOnce(isize, Answer) -> Result<Dialog, PlatformError> + Send + 'static,
) -> Result<Option<PathBuf>, &'static str> {
    let owner = owner(window)?;
    let (answers, answer) = oneshot::channel();
    let waiting = Waiting {
        window,
        dialog: Arc::default(),
    };
    let dialog = waiting.dialog.clone();
    let open = move || {
        let answer = move |choice| {
            let _ = answers.send(choice);
        };
        // Without a dialog nobody answers, and the other end sees that.
        if let Ok(opened) = show(owner, Box::new(answer)) {
            let _ = dialog.set(opened);
        }
    };
    window
        .run_on_main_thread(open)
        .map_err(|_| DIALOG_UNAVAILABLE)?;
    match answer.await {
        Ok(Ok(chosen)) => Ok(chosen),
        _ => Err(DIALOG_UNAVAILABLE),
    }
}

/// Closes the caller's own dialog, if it got one, once nobody waits for the answer.
struct Waiting<'a, R: Runtime> {
    window: &'a WebviewWindow<R>,
    dialog: Arc<OnceLock<Dialog>>,
}

impl<R: Runtime> Drop for Waiting<'_, R> {
    fn drop(&mut self) {
        let dialog = self.dialog.clone();
        // The main thread opens the dialog before it gets to this.
        let close = move || {
            if let Some(dialog) = dialog.get() {
                files::close(*dialog);
            }
        };
        let _ = self.window.run_on_main_thread(close);
    }
}

#[cfg(windows)]
fn owner<R: Runtime>(window: &WebviewWindow<R>) -> Result<isize, &'static str> {
    window
        .hwnd()
        .map(|handle| handle.0 as isize)
        .map_err(|_| DIALOG_UNAVAILABLE)
}

/// Only Windows wants to be told which window waits.
#[cfg(not(windows))]
fn owner<R: Runtime>(_: &WebviewWindow<R>) -> Result<isize, &'static str> {
    Ok(0)
}
