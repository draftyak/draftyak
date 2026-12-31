use super::{configure, open_main, open_trusted, refuse_download};
use crate::window_security::prepare_context;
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
