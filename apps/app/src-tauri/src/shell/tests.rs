use super::{configure, needs_next_launch, open_main, open_trusted, refuse_download};
use crate::{hub_host::HubPhase, window_security::prepare_context};
use std::path::PathBuf;
use tauri::{
    Context,
    test::{MockRuntime, mock_builder},
    webview::DownloadEvent,
};

#[test]
fn neither_window_saves_a_file_that_its_page_asks_for() {
    let mut context: Context<MockRuntime> = tauri::generate_context!(test = true);
    context.config_mut().identifier = "com.draftyak.tests.shell".into();
    let isolation = prepare_context(&mut context).unwrap();
    let app = configure(mock_builder(), isolation).build(context).unwrap();
    for window in [
        open_main(app.handle()).unwrap(),
        open_trusted(app.handle()).unwrap(),
    ] {
        for address in [
            "data:text/plain,DYTEST",
            "https://untrusted.invalid/DYTEST.txt",
        ] {
            let offered = PathBuf::from("DYTEST.txt");
            let mut destination = offered.clone();
            let request = DownloadEvent::Requested {
                url: address.parse().unwrap(),
                destination: &mut destination,
            };
            assert!(!refuse_download(window.as_ref().clone(), request));
            assert_eq!(destination, offered);
        }
    }
}

#[test]
fn only_a_used_up_launch_needs_the_app_started_again() {
    let failed = |code: &str| HubPhase::Failed(code.into());
    assert!(needs_next_launch(&failed("HUB_PAIRING_NEEDS_RESTART")));
    for hub in [
        HubPhase::Off,
        HubPhase::Waiting,
        HubPhase::Ready,
        failed("HUB_KEY_UNAVAILABLE"),
        failed("HUB_ENDED_TOO_OFTEN"),
    ] {
        assert!(!needs_next_launch(&hub), "{hub:?}");
    }
}
