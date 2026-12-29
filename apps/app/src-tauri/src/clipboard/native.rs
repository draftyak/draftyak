//! This system's clipboard.

use std::sync::Arc;

use tauri::{AppHandle, Runtime};
use zeroize::Zeroizing;

use super::{Answer, Clipboard, Unavailable};

pub use system::of;

#[cfg(any(windows, target_os = "macos"))]
mod system {
    use std::time::Duration;

    use draftyak_sidecar_platform::{PlatformError, clipboard};
    use tauri::async_runtime::spawn_blocking;
    use tokio::time::timeout;

    use super::*;

    /// The program that the text comes from may be slow, and macOS may ask the owner first.
    const PATIENCE: Duration = Duration::from_secs(60);

    struct System;

    pub fn of<R: Runtime>(_app: &AppHandle<R>) -> Arc<dyn Clipboard> {
        Arc::new(System)
    }

    async fn beside<T: Send + 'static>(
        work: impl FnOnce() -> Result<T, PlatformError> + Send + 'static,
    ) -> Result<T, Unavailable> {
        match timeout(PATIENCE, spawn_blocking(work)).await {
            Ok(Ok(Ok(done))) => Ok(done),
            _ => Err(Unavailable),
        }
    }

    impl Clipboard for System {
        fn text(&self, longest: usize) -> Answer<'_, Option<Zeroizing<String>>> {
            Box::pin(beside(move || {
                Ok(clipboard::text(longest)?.map(Zeroizing::new))
            }))
        }

        fn copy(&self, text: Zeroizing<String>) -> Answer<'_, ()> {
            Box::pin(beside(move || clipboard::copy(&text)))
        }
    }
}

#[cfg(target_os = "linux")]
mod system {
    use tauri::Manager;
    use tokio::sync::oneshot;

    use super::*;
    use crate::{clipboard::linux, window_security::TRUSTED_LABEL};

    /// The clipboard belongs to the thread that runs the windows.
    struct System<R: Runtime>(AppHandle<R>);

    pub fn of<R: Runtime>(app: &AppHandle<R>) -> Arc<dyn Clipboard> {
        Arc::new(System(app.clone()))
    }

    impl<R: Runtime> Clipboard for System<R> {
        fn text(&self, longest: usize) -> Answer<'_, Option<Zeroizing<String>>> {
            Box::pin(async move {
                let (asker, text) = oneshot::channel();
                let app = self.0.clone();
                // Whatever goes wrong there drops the sender, and that is an answer too.
                let ask = move || {
                    let parent = app
                        .get_webview_window(TRUSTED_LABEL)
                        .and_then(|window| window.gtk_window().ok());
                    let hint = "Paste the pairing code here.";
                    let _ = linux::text_or_ask(parent, "Pairing code", hint, longest, asker);
                };
                self.0.run_on_main_thread(ask).map_err(|_| Unavailable)?;
                text.await.map_err(|_| Unavailable)
            })
        }

        fn copy(&self, mut text: Zeroizing<String>) -> Answer<'_, ()> {
            Box::pin(async move {
                let (answer, copied) = oneshot::channel();
                let copy = move || {
                    let _ = answer.send(linux::copy(std::mem::take(&mut *text)));
                };
                self.0.run_on_main_thread(copy).map_err(|_| Unavailable)?;
                copied.await.ok().and_then(Result::ok).ok_or(Unavailable)
            })
        }
    }
}
