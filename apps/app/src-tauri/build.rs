fn main() {
    #[cfg(any(feature = "desktop", feature = "desktop-tests"))]
    {
        let attributes = tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "admin_open",
                "hub_events",
                "hub_events_stop",
                "hub_request",
                "open_link",
                "panel_close",
                "panel_press",
                "review_open",
                "shell_forget",
                "shell_open_pairing",
                "shell_open_setup",
                "shell_retry",
                "shell_select_mode",
                "shell_state",
                "shell_watch",
            ]),
        );
        // The manifest linked below goes into the app as well, which can hold only one.
        #[cfg(feature = "native-engine-tests")]
        let attributes = attributes
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attributes).expect("desktop build configuration refused");
    }
    #[cfg(feature = "native-engine-tests")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        let manifest = std::path::PathBuf::from(
            std::env::var_os("CARGO_MANIFEST_DIR").expect("native test manifest root missing"),
        )
        .join("native-engine-tests.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
}
