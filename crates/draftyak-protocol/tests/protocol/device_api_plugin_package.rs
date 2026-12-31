use draftyak_protocol::{
    device_api::{self as api, plugins},
    hash::{jcs_sha256, sha256_hex},
    jcs::canonicalize,
    sign::base64url_encode,
};
use serde_json::{Value, json};

const OPERATION: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

fn manifest() -> Value {
    json!({"id":"channel-dytest","version":"1.2.3","kind":"channel",
        "egress":{"rules":[{"class":"read","host":"chat.example.test"}]}})
}
fn inventory(files: usize) -> Value {
    let files: Vec<Value> = (0..files)
        .map(|n| json!({"path":format!("{n:0>200}"),"bytes":16_777_216,"sha256":"f".repeat(64)}))
        .collect();
    json!({"name":"@example/channel-dytest","version":"1.2.3",
        "integrity":format!("sha512-{}Aw==", "DYTEST".repeat(14)),
        "entry":format!("{:0>200}", 0),"files":files})
}
fn answer(manifest: &Value, inventory: &Value) -> Value {
    let encoded = |value: &Value| base64url_encode(canonicalize(value).unwrap().as_bytes());
    json!({"id":OPERATION,"manifest":encoded(manifest),"inventory":encoded(inventory)})
}
/// The review of an install whose hashes fit these documents.
fn review(manifest: &Value, inventory: &Value) -> Value {
    let subject = json!({"v":1,"intent":"install","registryId":"01ARZ3NDEKTSV4RRFFQ69G5FAW",
        "pluginId":"channel-dytest","ownerUserId":"01ARZ3NDEKTSV4RRFFQ69G5FAX","epoch":1,
        "from":null,"to":{"versionId":"01ARZ3NDEKTSV4RRFFQ69G5FAY","version":"1.2.3",
            "registryGeneration":1,"appVersion":"1.0.0",
            "inventoryDigest":jcs_sha256(inventory).unwrap(),
            "manifestDigest":jcs_sha256(manifest).unwrap(),
            "egressDigest":jcs_sha256(&manifest["egress"]).unwrap(),
            "sendDigest":null,"surfaceDigest":"e".repeat(64)}});
    json!({"id":OPERATION,"kind":"plugin.install","digest":jcs_sha256(&subject).unwrap(),
        "subject":subject,"expiresAt":1_790_000_000_000_u64,"remainingMs":120_000})
}

#[test]
fn a_window_gets_the_documents_that_the_review_stands_for_and_no_others() {
    let (manifest, inventory) = (manifest(), inventory(2));
    let shown = review(&manifest, &inventory);
    let package = plugins::plugin_package(&answer(&manifest, &inventory), &shown).unwrap();
    assert_eq!(package.manifest, manifest);
    assert_eq!(package.inventory, inventory);

    for (member, other) in [
        ("id", json!("channel-other")),
        ("version", json!("1.2.4")),
        ("egress", json!({"rules":[]})),
        ("egress", json!(null)),
        ("send", json!({"render":"json-template"})),
        ("license", json!("MIT")),
    ] {
        let mut changed = manifest.clone();
        changed[member] = other;
        let changed = answer(&changed, &inventory);
        assert_eq!(plugins::plugin_package(&changed, &shown), None, "{member}");
    }
    let swapped = answer(&inventory, &manifest);
    assert_eq!(plugins::plugin_package(&swapped, &shown), None);

    // The hash of other bytes for the same document helps nobody.
    let spaced = serde_json::to_vec_pretty(&manifest).unwrap();
    let mut loose = answer(&manifest, &inventory);
    loose["manifest"] = json!(base64url_encode(&spaced));
    let mut shown = shown;
    shown["subject"]["to"]["manifestDigest"] = json!(sha256_hex(&spaced));
    shown["digest"] = json!(jcs_sha256(&shown["subject"]).unwrap());
    assert!(api::check_schema("OperationReview", &shown));
    assert_eq!(plugins::plugin_package(&loose, &shown), None);
}

#[test]
fn both_documents_fit_into_one_answer_at_their_largest() {
    let zeros = |bytes: usize| json!(base64url_encode(&vec![0; bytes]));
    let received = |manifest: usize, inventory: usize| {
        let answer =
            json!({"id":OPERATION,"manifest":zeros(manifest),"inventory":zeros(inventory)});
        api::check_route_response_bytes("plugin-package", &serde_json::to_vec(&answer).unwrap())
    };
    let (manifest, files) = (
        plugins::PLUGIN_MANIFEST_MAX_BYTES,
        plugins::PLUGIN_INVENTORY_MAX_BYTES,
    );
    assert!(received(manifest, files));
    assert!(!received(manifest + 1, files));
    assert!(!received(manifest, files + 1));

    let largest = inventory(plugins::PLUGIN_FILES_MAX);
    assert!(api::check_schema("PluginInventory", &largest));
    assert!(canonicalize(&largest).unwrap().len() < files);
    let more = inventory(plugins::PLUGIN_FILES_MAX + 1);
    assert!(!api::check_schema("PluginInventory", &more));
}
