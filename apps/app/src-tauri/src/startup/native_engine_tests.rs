//! Ends a real event loop, because Tauri's mock runtime can't exit. No window opens.

use super::when_ready;

#[test]
fn a_part_that_cannot_start_ends_the_app() {
    let app = tauri::Builder::<tauri::Wry>::default()
        .any_thread()
        .build(tauri::generate_context!())
        .expect("build an app without a window");
    let code = app.run_return(|app, event| {
        when_ready(app, &event, || Err::<(), _>("DYTEST refused".into()));
    });
    assert_eq!(code, 1);
}
