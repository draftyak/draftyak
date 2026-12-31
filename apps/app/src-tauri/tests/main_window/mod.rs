//! The main window in the system's own web engine: the first choice, and the page's way to its hub.

use std::{
    env, fs,
    path::PathBuf,
    process,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use draftyak_desktop::window_security::{IsolationOrigin, prepare_context};
use serde_json::Value;
use tauri::{Context, WebviewWindow, Wry, utils::config::AppDirectoriesOverride};

pub mod first_choice;
pub mod hub_page;

const WAIT: Duration = Duration::from_secs(30);

fn until<T>(what: &str, mut look: impl FnMut() -> Option<T>) -> T {
    let by = Instant::now() + WAIT;
    loop {
        if let Some(found) = look() {
            return found;
        }
        assert!(Instant::now() < by, "{what} took too long");
        thread::sleep(Duration::from_millis(50));
    }
}

/// What `script` came to. A page that still loads answers with nothing.
fn evaluate(window: &WebviewWindow<Wry>, script: &str) -> Value {
    let (sender, value) = mpsc::channel();
    let asked = window.eval_with_callback(script, move |json| {
        let _ = sender.send(json);
    });
    if asked.is_err() {
        return Value::Null;
    }
    let json = value.recv_timeout(Duration::from_secs(5));
    json.map_or(Value::Null, |json| {
        serde_json::from_str(&json).unwrap_or(Value::Null)
    })
}

/// An empty profile of this test's own.
struct Profile(PathBuf);

impl Profile {
    fn new() -> Self {
        let folder = env::temp_dir().join(format!("draftyak-main-window-{}", process::id()));
        fs::create_dir(&folder).expect("a new profile folder");
        Self(folder)
    }

    /// The app with the built page, an identity that no installed one has, and this profile.
    fn context(&self, identifier: &str) -> (Context<Wry>, IsolationOrigin) {
        let mut context: Context<Wry> = tauri::generate_context!();
        let config = context.config_mut();
        config.identifier = identifier.into();
        config.app.app_directories_override = Some(AppDirectoriesOverride::Root(self.0.clone()));
        let isolation = prepare_context(&mut context).expect("an isolated context");
        (context, isolation)
    }

    /// The engine may still hold its files for a moment. What stays is an empty test profile.
    fn remove(self) {
        let by = Instant::now() + Duration::from_secs(10);
        while fs::remove_dir_all(&self.0).is_err() && self.0.exists() && Instant::now() < by {
            thread::sleep(Duration::from_millis(50));
        }
    }
}
