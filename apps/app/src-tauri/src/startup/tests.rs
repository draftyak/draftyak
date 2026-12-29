use super::{InTheTray, Restart, start, when_ready};
use crate::{
    profile::{ProfileChoice, ProfileName, context::configure_context},
    shell::{self, OpeningMain},
    window_security::{MAIN_LABEL, prepare_context},
};
use std::{cell::Cell, fs, path::PathBuf};
use tauri::{
    App, Builder, Context, Env, Manager, RunEvent,
    plugin::Builder as PluginBuilder,
    test::{MockRuntime, mock_builder},
};

const REFUSED: Option<&str> = Some("DESKTOP_STARTUP_FAILED");

fn named(name: &str) -> ProfileChoice {
    ProfileChoice::Named(ProfileName::new(name).expect("DYTEST canonical profile refused"))
}

fn compiled_context(choice: &ProfileChoice) -> Context<MockRuntime> {
    let mut context = tauri::generate_context!(test = true);
    configure_context(&mut context, choice).expect("DYTEST compiled context refused");
    context
}

fn start_held(
    builder: Builder<MockRuntime>,
    configured: &ProfileChoice,
    choice: &ProfileChoice,
    quiet: bool,
    hold: impl FnOnce(&App<MockRuntime>) -> Result<bool, &'static str>,
) -> Result<Option<App<MockRuntime>>, &'static str> {
    let mut context = compiled_context(configured);
    let isolation = prepare_context(&mut context).expect("DYTEST compiled isolation refused");
    let builder = shell::configure(builder, isolation);
    start(builder, context, choice, quiet, hold)
}

fn start_configured(
    builder: Builder<MockRuntime>,
    configured: &ProfileChoice,
    choice: &ProfileChoice,
) -> Result<App<MockRuntime>, &'static str> {
    start_held(builder, configured, choice, false, |_| Ok(true))
        .map(|app| app.expect("DYTEST held profile without an app"))
}

/// The folder of a test profile. It is empty before the test and gone after it.
struct ProfileFolder(PathBuf);

impl ProfileFolder {
    fn of(choice: &ProfileChoice) -> Self {
        let app = mock_builder()
            .build(compiled_context(choice))
            .expect("DYTEST mock application refused");
        let folder = Self(
            app.path()
                .app_local_data_dir()
                .expect("DYTEST profile folder unavailable"),
        );
        folder.clear();
        folder
    }

    // Removes only what these tests create, and no folder that holds anything else.
    fn clear(&self) {
        for folder in ["webview/main", "webview", ""] {
            let _ = fs::remove_dir(self.0.join(folder));
        }
        if self.0.is_file() {
            let _ = fs::remove_file(&self.0);
        }
    }
}

impl Drop for ProfileFolder {
    fn drop(&mut self) {
        self.clear();
    }
}

#[test]
fn a_started_app_has_opened_its_main_window() {
    let choice = named("dytest-startup-window");
    let folder = ProfileFolder::of(&choice);
    let app = start_configured(mock_builder(), &choice, &choice).expect("DYTEST start refused");
    assert_eq!(
        app.webview_windows().into_keys().collect::<Vec<_>>(),
        [MAIN_LABEL]
    );
    assert!(folder.0.join("webview/main").is_dir());
}

#[test]
fn a_main_window_that_is_there_already_is_not_opened_again() {
    let choice = named("dytest-startup-once");
    let _folder = ProfileFolder::of(&choice);
    let started = start_held(mock_builder(), &choice, &choice, false, |app| {
        shell::open_main(app.handle()).expect("DYTEST window refused");
        Ok(true)
    });
    let app = started.expect("DYTEST start refused").expect("an app");
    assert_eq!(app.webview_windows().len(), 1);
}

#[test]
fn a_main_window_that_another_thread_is_opening_is_left_to_it() {
    let choice = named("dytest-startup-opening");
    let _folder = ProfileFolder::of(&choice);
    let started = start_held(mock_builder(), &choice, &choice, true, |_| Ok(true));
    let app = started.expect("DYTEST start refused").expect("an app");
    let opening = app.state::<OpeningMain>();
    let held = opening.0.lock().expect("DYTEST lock refused");
    shell::open_main_once(app.handle()).expect("DYTEST window refused");
    assert!(app.webview_windows().is_empty());
    drop(held);
    shell::open_main_once(app.handle()).expect("DYTEST window refused");
    assert_eq!(app.webview_windows().len(), 1);
}

#[test]
fn a_quiet_start_opens_no_window() {
    let choice = named("dytest-startup-quiet");
    let folder = ProfileFolder::of(&choice);
    let started = start_held(mock_builder(), &choice, &choice, true, |_| Ok(true));
    let app = started.expect("DYTEST start refused").expect("an app");
    assert!(app.webview_windows().is_empty());
    assert!(!folder.0.exists());
}

#[test]
fn a_profile_that_another_app_has_opens_no_window() {
    let choice = named("dytest-startup-held");
    let folder = ProfileFolder::of(&choice);
    for answer in [Ok(false), Err("DYTEST_IN_USE")] {
        let started = start_held(mock_builder(), &choice, &choice, false, |app| {
            assert!(app.webview_windows().is_empty());
            answer
        });
        assert_eq!(started.map(|app| app.is_some()), answer);
        assert!(!folder.0.exists());
    }
}

#[test]
fn another_profiles_folders_end_the_start_before_a_window_opens() {
    let configured = named("dytest-startup-other");
    let folder = ProfileFolder::of(&configured);
    let answer = start_configured(mock_builder(), &configured, &named("dytest-startup"));
    assert_eq!(answer.err(), REFUSED);
    assert!(!folder.0.exists());
}

#[test]
fn a_window_that_cannot_open_ends_the_start_with_the_fixed_code() {
    let choice = named("dytest-startup-blocked");
    let folder = ProfileFolder::of(&choice);
    fs::create_dir_all(folder.0.parent().expect("DYTEST profile parent missing"))
        .expect("DYTEST profile parent unavailable");
    fs::write(&folder.0, "DYTEST").expect("DYTEST profile file unavailable");
    assert_eq!(
        start_configured(mock_builder(), &choice, &choice).err(),
        REFUSED
    );
}

#[test]
fn an_app_that_cannot_be_built_ends_the_start_with_the_fixed_code() {
    let choice = named("dytest-startup-build");
    let broken = PluginBuilder::<MockRuntime>::new("dytest")
        .setup(|_, _| Err("DYTEST plugin refused".into()))
        .build();
    assert_eq!(
        start_configured(mock_builder().plugin(broken), &choice, &choice).err(),
        REFUSED
    );
}

#[test]
fn a_part_that_needs_the_event_loop_starts_once_it_is_ready() {
    let app = mock_builder()
        .build(compiled_context(&named("dytest-startup-ready")))
        .expect("DYTEST mock application refused");
    let begun = Cell::new(0);
    for event in [
        RunEvent::Resumed,
        RunEvent::Ready,
        RunEvent::MainEventsCleared,
    ] {
        when_ready(app.handle(), &event, || {
            begun.set(begun.get() + 1);
            Ok(())
        });
    }
    assert_eq!(begun.get(), 1);
}

/// An app that began in the tray.
fn quiet_app() -> App<MockRuntime> {
    let mut env = Env::default();
    env.args_os = ["DYTEST", "--profile", "work", "--minimized"]
        .map(Into::into)
        .into();
    mock_builder()
        // Tauri keeps this one instead of its own.
        .manage(env)
        .build(compiled_context(&named("dytest-startup-again")))
        .expect("DYTEST mock application refused")
}

#[test]
fn an_app_that_starts_again_from_the_tray_stays_there() {
    let app = quiet_app();
    app.manage(InTheTray);
    let started = Cell::new(false);
    let mut restart = Restart { asked: true };
    restart.on_event(app.handle(), &RunEvent::Exit, |env| {
        let arguments = ["DYTEST", "--profile", "work", "--minimized"];
        assert_eq!(env.args_os, arguments);
        started.set(true);
    });
    assert!(started.get());
}

#[test]
fn only_an_end_that_asked_for_a_restart_starts_the_app_again_and_with_its_window() {
    let app = quiet_app();
    let started = Cell::new(0);
    let start = |env: &Env| {
        assert_eq!(env.args_os, ["DYTEST", "--profile", "work"]);
        started.set(started.get() + 1);
    };
    for (asked, starts) in [(false, 0), (true, 1)] {
        let mut restart = Restart { asked };
        for event in [RunEvent::Ready, RunEvent::Exit] {
            restart.on_event(app.handle(), &event, start);
        }
        assert_eq!(started.get(), starts);
    }
}
