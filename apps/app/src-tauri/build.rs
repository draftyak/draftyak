fn main() {
    #[cfg(any(feature = "desktop", feature = "desktop-tests"))]
    {
        let attributes = tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "admin_open",
                "backup_choose",
                "backup_start",
                "backup_state",
                "backup_stop",
                "backup_watch",
                "device_removal_open",
                "hub_events",
                "hub_events_stop",
                "hub_request",
                "open_link",
                "panel_close",
                "panel_press",
                "review_open",
                "shell_forget",
                "shell_open_pairing",
                "shell_open_restore",
                "shell_open_setup",
                "shell_retry",
                "shell_select_mode",
                "shell_state",
                "shell_watch",
                "slack_tokens_open",
            ]),
        );
        // The manifest linked below goes into the app as well, which can hold only one.
        #[cfg(any(
            feature = "native-engine-tests",
            all(feature = "desktop", feature = "desktop-tests")
        ))]
        let attributes = attributes
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
        tauri_build::try_build(attributes).expect("desktop build configuration refused");
    }
    // A test program with the tray and the windows doesn't start on Windows without the manifest.
    #[cfg(any(
        feature = "native-engine-tests",
        all(feature = "desktop", feature = "desktop-tests")
    ))]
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
