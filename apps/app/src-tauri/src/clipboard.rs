//! The clipboard, for pairing codes. Native code looks at it once, when the owner asks for that in
//! the approval window, so that no web page ever sees a code that was copied elsewhere.

#[cfg(all(feature = "desktop", target_os = "linux"))]
mod linux;
#[cfg(feature = "desktop")]
pub mod native;

use std::pin::Pin;

use zeroize::Zeroizing;

/// The system keeps this app from its clipboard, or another program has it open.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Unavailable;

pub type Answer<'a, T> = Pin<Box<dyn Future<Output = Result<T, Unavailable>> + Send + 'a>>;

pub trait Clipboard: Send + Sync + 'static {
    /// Its text. `None` stands for anything else and for a text of more than `longest` bytes.
    fn text(&self, longest: usize) -> Answer<'_, Option<Zeroizing<String>>>;

    /// Replaces what it holds. The text is marked, so that no history of copied texts keeps it.
    fn copy(&self, text: Zeroizing<String>) -> Answer<'_, ()>;
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::{Arc, Mutex};

    use super::{Answer, Clipboard, Unavailable};
    use zeroize::Zeroizing;

    /// A clipboard in memory. `None` can't be used at all.
    #[derive(Clone)]
    pub(crate) struct Board(Arc<Mutex<Option<String>>>);

    impl Default for Board {
        fn default() -> Self {
            Self(Arc::new(Mutex::new(Some(String::new()))))
        }
    }

    impl Board {
        pub(crate) fn hold(&self, text: Option<&str>) {
            *self.0.lock().unwrap() = text.map(str::to_owned);
        }

        pub(crate) fn held(&self) -> Option<String> {
            self.0.lock().unwrap().clone()
        }
    }

    impl Clipboard for Board {
        fn text(&self, longest: usize) -> Answer<'_, Option<Zeroizing<String>>> {
            let held = self.held().ok_or(Unavailable);
            Box::pin(async move {
                let fits = |text: &String| !text.is_empty() && text.len() <= longest;
                held.map(|text| Some(text).filter(fits).map(Zeroizing::new))
            })
        }

        fn copy(&self, text: Zeroizing<String>) -> Answer<'_, ()> {
            let copied = self
                .0
                .lock()
                .unwrap()
                .as_mut()
                .map(|held| held.clone_from(&text));
            Box::pin(async move { copied.ok_or(Unavailable) })
        }
    }
}
