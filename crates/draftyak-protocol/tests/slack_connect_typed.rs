use draftyak_protocol::slack_connect::{
    self as slack, SlackConnectRefused, SlackFlowTokensRequest,
};
use serde_json::json;

const FLOW: &str = "01JAZ3W3B6Q8M2V0G5T9K4X7RC";
const USER: &str = "xoxp-DYTEST-user-canary-7f3a";
const APP: &str = "xapp-DYTEST-app-canary-91b2";
const ROUTE: &str = "tokens";

fn characters() -> impl Iterator<Item = char> {
    (0..0x180_u32)
        .chain([
            0x200b, 0x2028, 0x2029, 0x3002, 0xfeff, 0xff0f, 0xff24, 0x1f511,
        ])
        .filter_map(char::from_u32)
}

fn assert_hidden(text: &str) {
    for private in ["DYTEST", "canary", "xoxp", "xapp"] {
        assert!(!text.contains(private), "{text}");
    }
}

#[test]
fn debug_output_leaves_out_both_tokens() {
    let request = SlackFlowTokensRequest::new(FLOW, USER, APP).unwrap();
    for text in [format!("{request:?}"), format!("{request:#?}")] {
        assert_hidden(&text);
        assert!(text.contains(FLOW), "{text}");
        assert_eq!(text.matches("[redacted]").count(), 2, "{text}");
    }
}

#[test]
fn refusals_carry_one_fixed_message_and_no_submitted_value() {
    for (flow, user, app) in [
        (FLOW, "xoxp-DYTEST canary", APP),
        (FLOW, USER, "xapp-DYTEST-canary\n"),
        (FLOW, APP, USER),
        (FLOW, APP, APP),
        (FLOW, USER, USER),
        (FLOW, "xoxb-DYTEST-bot-canary", APP),
        (FLOW, "", APP),
        (FLOW, USER, ""),
        (USER, USER, APP),
        ("", USER, APP),
    ] {
        let error = SlackFlowTokensRequest::new(flow, user, app).unwrap_err();
        assert_eq!(error, SlackConnectRefused);
        assert_eq!(error.to_string(), "Slack connect request refused");
        assert_hidden(&format!("{error:?}"));
    }
}

#[test]
fn a_token_takes_every_visible_ascii_character_and_no_other() {
    let mut taken = 0;
    for character in characters() {
        let visible = ('!'..='~').contains(&character);
        taken += u32::from(visible);
        for tail in [
            format!("{character}"),
            format!("DYTEST{character}"),
            format!("{character}DYTEST"),
        ] {
            let (user, app) = (format!("xoxp-{tail}"), format!("xapp-{tail}"));
            assert_eq!(slack::check_user_token(&user), visible, "{character:?}");
            assert_eq!(slack::check_app_token(&app), visible, "{character:?}");
            for (user, app) in [(user.as_str(), APP), (USER, app.as_str())] {
                let body = json!({ "flowId": FLOW, "userToken": user, "appToken": app });
                assert_eq!(slack::check_route_request(ROUTE, &body), visible);
                let received = serde_json::to_vec(&body).unwrap();
                assert_eq!(slack::check_route_request_bytes(ROUTE, &received), visible);
                assert_eq!(
                    SlackFlowTokensRequest::new(FLOW, user, app).is_ok(),
                    visible,
                    "{character:?}"
                );
            }
        }
    }
    assert_eq!(taken, 94);
}

#[test]
fn the_longest_tokens_fit_and_a_larger_body_is_refused_before_it_is_read() {
    let filled = |tail: &str| (format!("xoxp-{tail}"), format!("xapp-{tail}"));
    let (user, app) = filled(&"\\".repeat(1024));
    let body = SlackFlowTokensRequest::new(FLOW, &user, &app)
        .unwrap()
        .to_json()
        .unwrap();
    assert!(body.len() > 4096 && body.len() <= 8192);
    assert!(slack::check_route_request_bytes(ROUTE, &body));
    let (user, app) = filled(&"x".repeat(1025));
    assert!(SlackFlowTokensRequest::new(FLOW, &user, APP).is_err());
    assert!(SlackFlowTokensRequest::new(FLOW, USER, &app).is_err());

    let (user, app) = filled(&"\\u0078".repeat(1024));
    let escaped = format!(r#"{{"flowId":"{FLOW}","userToken":"{user}","appToken":"{app}"}}"#);
    let read = serde_json::from_str(&escaped).unwrap();
    assert!(slack::check_route_request(ROUTE, &read));
    assert!(!slack::check_route_length(ROUTE, "request", escaped.len()));
    assert!(!slack::check_route_request_bytes(ROUTE, escaped.as_bytes()));
}
