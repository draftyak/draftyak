//! The dialog itself, which needs a window and the system's main thread.

use draftyak_sidecar_platform::files::{self, Question};
use tauri::{Runtime, WebviewWindow, async_runtime};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

use super::{UNREADABLE, read};

/// The system shows no dialog, or one is open already.
const DIALOG_UNAVAILABLE: &str = "FILE_DIALOG_UNAVAILABLE";

/// The content of the file that the user chooses, up to `limit` bytes, or `None` if they choose
/// none. The dialog belongs to `window` and closes once nobody waits for its answer.
pub async fn read_chosen<R: Runtime>(
    window: &WebviewWindow<R>,
    question: Question,
    limit: usize,
) -> Result<Option<Zeroizing<Vec<u8>>>, &'static str> {
    let owner = owner(window)?;
    let (answers, answer) = oneshot::channel();
    let open = move || {
        // Without a dialog nobody answers, and the other end sees that.
        let _ = files::choose(owner, question, move |choice| {
            let _ = answers.send(choice);
        });
    };
    window
        .run_on_main_thread(open)
        .map_err(|_| DIALOG_UNAVAILABLE)?;
    let waiting = Waiting(window);
    let choice = answer.await;
    drop(waiting);
    let Ok(Ok(chosen)) = choice else {
        return Err(DIALOG_UNAVAILABLE);
    };
    let Some(path) = chosen else {
        return Ok(None);
    };
    async_runtime::spawn_blocking(move || read(&path, limit))
        .await
        .unwrap_or(Err(UNREADABLE))
        .map(Some)
}

struct Waiting<'a, R: Runtime>(&'a WebviewWindow<R>);

impl<R: Runtime> Drop for Waiting<'_, R> {
    fn drop(&mut self) {
        let _ = self.0.run_on_main_thread(files::close);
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
