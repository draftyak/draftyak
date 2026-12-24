use super::main_document_at;
use tauri::Url;

const ON_WINDOWS: &str = "https://tauri.localhost";
const ELSEWHERE: &str = "tauri://localhost";

fn url(address: &str) -> Url {
    Url::parse(address).expect("DYTEST address refused")
}

#[test]
fn the_main_document_opens_at_the_bare_origin_of_every_system() {
    for origin in [ON_WINDOWS, ELSEWHERE] {
        for path in ["", "/", "/index.html"] {
            let address = format!("{origin}{path}");
            assert!(main_document_at(&url(&address), origin), "{address}");
        }
    }
}

#[test]
fn no_other_address_counts_as_the_main_document() {
    for address in [
        "tauri://localhost?next=x",
        "tauri://localhost?",
        "tauri://localhost:123",
        "tauri://owner@localhost",
        "tauri://:secret@localhost",
        "tauri://localhost.invalid",
        "tauri://LOCALHOST",
        "tauri://untrusted.invalid",
        "tauri://",
        "tauri:",
        "tauri:localhost",
        "tauri:/index.html",
        "tauri://localhost//",
        "tauri://localhost/index.html/",
        "tauri://localhost/other.html",
        "approval://localhost",
        "ipc://localhost",
        "https://localhost",
        "https://tauri.localhost",
    ] {
        assert!(!main_document_at(&url(address), ELSEWHERE), "{address}");
    }
    for address in [
        "https://tauri.localhost?next=x",
        "https://tauri.localhost:123",
        "https://owner@tauri.localhost",
        "https://tauri.localhost.invalid",
        "http://tauri.localhost",
        "tauri://localhost",
    ] {
        assert!(!main_document_at(&url(address), ON_WINDOWS), "{address}");
    }
}
