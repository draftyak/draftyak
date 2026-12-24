use draftyak_protocol::sign::base64url_encode;
use draftyak_transport::{
    CodecError,
    payload::{Payload, hub_id},
    sidecar::derive_window_secrets,
};
use serde_json::Value;
use zeroize::Zeroize;

#[test]
fn every_merged_payload_vector_checks_error_precedence_and_native_round_trip() {
    let vectors: Value =
        serde_json::from_str(include_str!("../../../spec/vectors/pairing/payloads.json")).unwrap();
    let now = vectors["now"].as_u64().unwrap();
    for case in vectors["cases"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        match Payload::decode(text, now) {
            Ok(payload) => {
                assert!(
                    case.get("error").is_none(),
                    "unexpected accepted payload vector"
                );
                assert_eq!(payload.encode_native(), text);
                assert_eq!(payload.preview().hub_id, case["hubId"].as_str().unwrap());
                assert_eq!(
                    payload.preview().name,
                    case["payload"]["name"].as_str().unwrap()
                );
                assert_eq!(
                    payload.expires_at_ms(),
                    case["payload"]["exp"].as_u64().unwrap()
                );
                assert_eq!(format!("{payload:?}"), "Payload([redacted])");
            }
            Err(error) => assert_eq!(
                Some(error.code()),
                case["error"].as_str(),
                "payload error precedence"
            ),
        }
    }
}
#[test]
fn both_merged_public_hub_id_vectors_use_the_full_pin_prefix() {
    let vectors: Value =
        serde_json::from_str(include_str!("../../../spec/vectors/pairing/proofs.json")).unwrap();
    for case in vectors["hubIds"].as_array().unwrap() {
        let text = case["hid"].as_str().unwrap();
        let pin: Vec<u8> = text
            .as_bytes()
            .chunks_exact(2)
            .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(
            hub_id(&pin.try_into().unwrap()),
            case["display"].as_str().unwrap()
        );
    }
}
#[test]
fn the_sidecar_window_keeps_the_forms_of_a_code_and_names_only_this_computer() {
    let (pin, now) = ([0xa5; 32], 1_792_342_800_000);
    let mut window = derive_window_secrets(&[7; 16]).unwrap();
    let payload = Payload::for_sidecar(&pin, 49_152, &window, now).unwrap();
    assert_eq!(payload.hub_pin(), pin);
    assert_eq!(payload.native_addresses(), ["127.0.0.1:49152"]);
    assert_eq!(payload.expires_at_ms(), now + 300_000);
    assert_eq!(base64url_encode(&payload.exporter_context()), window.pid());
    assert_eq!(format!("{payload:?}"), "Payload([redacted])");
    let code = payload.encode_native();
    let decoded = Payload::decode(&code, now).unwrap();
    assert_eq!(decoded.encode_native(), code);

    let refused = |port, window: &_, now| {
        let payload = Payload::for_sidecar(&pin, port, window, now);
        matches!(payload, Err(CodecError::PayloadInvalid))
    };
    assert!(refused(0, &window, now), "a port that nothing listens on");
    assert!(refused(1, &window, u64::MAX), "a clock past every code");
    window.zeroize();
    assert!(refused(1, &window, now), "a window without its secrets");
}
#[test]
fn invalid_clock_input_and_static_diagnostics_never_include_payload_text() {
    assert!(matches!(
        Payload::decode("PRIVATE_SYNTHETIC_CODE", 1 << 53),
        Err(CodecError::InvalidInput)
    ));
    assert_eq!(CodecError::InvalidInput.code(), "PAIR_INVALID_INPUT");
    assert_eq!(CodecError::Expired.code(), "PAIR_EXPIRED");
}
