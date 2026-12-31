use super::start;
use crate::{
    profile::{ProfileChoice, ProfileName, context::configure_context},
    shell,
    window_security::{MAIN_LABEL, prepare_context},
};
use std::{fs, path::PathBuf};
use tauri::{
    App, Builder, Context, Manager,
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

fn start_configured(
    builder: Builder<MockRuntime>,
    configured: &ProfileChoice,
    choice: &ProfileChoice,
) -> Result<App<MockRuntime>, &'static str> {
    let mut context = compiled_context(configured);
    let isolation = prepare_context(&mut context).expect("DYTEST compiled isolation refused");
    start(shell::configure(builder, isolation), context, choice)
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
