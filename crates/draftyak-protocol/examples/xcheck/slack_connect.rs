use draftyak_protocol::slack_connect as slack;
use serde_json::{Map, Value, json};

pub const COMMANDS: &[(&str, super::Command)] = &[("slack-connect", run)];

fn run(request: &Map<String, Value>) -> Result<Value, String> {
    let action = super::field(request, "action")?;
    let get = |name: &str| request.get(name).unwrap_or(&Value::Null);
    let text = |name: &str| get(name).as_str().unwrap_or("");
    let route = text("route");
    let valid = match action {
        "catalogue" => return Ok(slack::catalogue()),
        // The body the typed request writes, as hex, or a refusal.
        "build" => {
            let body = slack::SlackFlowTokensRequest::new(
                text("flowId"),
                text("userToken"),
                text("appToken"),
            )
            .and_then(|request| request.to_json());
            return Ok(match body {
                Ok(bytes) => json!({ "hex": super::hex(&bytes) }),
                Err(_) => json!({ "refused": true }),
            });
        }
        "access" => slack::route_allows(route, get("peer")),
        "cap" => get("length")
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .is_some_and(|n| slack::check_route_length(route, text("direction"), n)),
        "request" | "response" if request.contains_key("receivedHex") => {
            let bytes = super::hex_field(request, "receivedHex")?;
            if action == "request" {
                slack::check_route_request_bytes(route, &bytes)
            } else {
                slack::check_route_response_bytes(route, &bytes)
            }
        }
        "request" => slack::check_route_request(route, get("value")),
        "response" => slack::check_route_response(route, get("value")),
        _ => return Err("unknown Slack connect action".into()),
    };
    Ok(json!({ "valid": valid }))
}
