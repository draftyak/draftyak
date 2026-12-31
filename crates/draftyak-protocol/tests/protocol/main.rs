//! One target for all tests of this crate, so a new test file doesn't change the audited list of targets.
mod admin_groups;
mod agent_session_vectors;
mod ai_credential_subjects;
mod confirmation_presets;
mod device_api_addresses;
mod device_api_admin;
mod device_api_events;
mod device_api_guards;
mod device_api_hub_key;
mod device_api_messages;
mod device_api_operations;
mod device_api_plugin_package;
mod device_api_policy;
mod device_api_secret;
mod device_api_unicode;
mod device_api_vectors;
mod direct_deserialize;
mod flags_errors;
mod hub_key_rotate_errors;
mod hub_runtime_vectors;
mod jcs_sign_properties;
mod jcs_sign_vectors;
mod oauth_relay_typed;
mod oauth_relay_vectors;
mod received_value_bounds;
mod schedule_vectors;
mod scheduled_summary_vectors;
mod snapshot_vectors;
mod statement_dispatch_values;
mod statement_errors;
mod statement_vectors;
mod value_route_bounds;

#[test]
fn every_file_in_this_folder_is_a_module() {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/protocol");
    let mut files: Vec<String> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name != "main.rs")
        .map(|name| format!("mod {};", name.trim_end_matches(".rs")))
        .collect();
    files.sort();
    let listed: Vec<&str> = include_str!("main.rs")
        .lines()
        .filter(|line| line.starts_with("mod "))
        .collect();
    assert_eq!(files, listed);
}
