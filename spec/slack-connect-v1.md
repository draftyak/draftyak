# Slack connect v1

This is the L2 contract for the one call that hands a Slack workspace's two
tokens to the hub. The owner creates a Slack app of their own, installs it in the
workspace and copies a user token (`xoxp-`) and an app-level token (`xapp-`). They
enter both in the desktop's native window, never in the web page.

This contract fixes the shapes, the byte caps, who may call the route and what a
call can answer. The flow's start, status and cancel calls (hub requests from the
app), the checks with Slack and the final `account.connect` review (through the
[device API](device-api-v1.md)) belong to the hub's Slack connection flow.

The request refuses unknown members; the flow view is checked only as a JSON
object. ULIDs and canonical JSON follow [Encodings](README.md#encodings). Errors
use the device API's `{code}` answers
([Device API v1](device-api-v1.md#events-and-failures)), which never echo input.

## Route

`SLACK_CONNECT_ROUTES` gives the same table in TypeScript and Rust. The route is
`POST`, for a known, non-revoked device of role `device`, confirmed in the
current epoch and holding `admin`, since connecting an account is an admin op.
A pending device holds no capability.

| ID | Path | Request / cap | Answer / cap |
|---|---|---|---|
| tokens | `/device/v1/accounts/slack/flow/tokens` | SlackFlowTokensRequest / 8 KiB | SlackFlowView / 8 KiB |

Caps count the **received bytes**, before JSON parsing, and ordinary JSON
whitespace counts. `checkSlackConnectRequestBytes` and
`checkSlackConnectResponseBytes` (Rust: `check_route_request_bytes`,
`check_route_response_bytes`) check the cap, then parse strictly and check the
shape. The value forms check a value's canonical JSON instead, for callers
without received bytes, so a value that isn't plain JSON data is refused.
Admission takes the device API's peer form, whose capabilities are distinct
capability names: `slackConnectRouteAllows` (Rust: `route_allows`).

## Request

SlackFlowTokensRequest is `{flowId, userToken, appToken}`:

- `flowId` is a ULID.
- `userToken` is `xoxp-` and then 1–1,024 visible ASCII characters, U+0021 to
  U+007E.
- `appToken` is `xapp-` and then 1–1,024 of the same characters.

Nothing is trimmed: a space or a line break pasted with a token is refused. So is
a bot token (`xoxb-`), a token of any other kind, and a user or app-level token in
the other one's place. The longest tokens fit the cap with every escape that JSON
requires; a body that escapes more than that can be longer than the cap, and is
then refused.

The form shows neither that a token works nor that both belong to the same app.

## Answer

SlackFlowView is the hub's view of the flow after the call. Its members are the
hub's and carry no token; both languages check only that it is a strict JSON
object (no repeated member names) within the cap. A refused token is never
echoed, neither in this view nor in an error.

The hub asks Slack about both tokens before it answers, so the answer can take up
to 25 seconds after the whole request has arrived. The desktop's time limit for
this call has to be longer than that, and so longer than for its other calls. A
token that Slack refuses isn't an error, nor is a check that Slack doesn't
answer: the hub still answers with the flow view, which says what came out, and
the flow takes new tokens unless it ended.

## Errors

The route can answer `INVALID_REQUEST`, `FORBIDDEN`, `NOT_FOUND`, `TOO_LARGE`,
`STALE` and `UNAVAILABLE`.

- Only the device that started a flow may send tokens for it. A flow that another
  device started, or that the hub doesn't know, is `NOT_FOUND`.
- A flow that can't take tokens now is `STALE`: the hub is still checking earlier
  ones, or the flow has reached its review or ended. Such a call changes nothing,
  so the tokens being checked stay.

## Rules for the desktop and the hub

- The desktop sends the tokens natively, never through the web page. It forgets
  them after the answer, whatever it is, and also when no answer comes. The
  flow's status then shows whether the owner has to enter them again.
- The hub checks both tokens with Slack before the flow reaches its review.
- The hub keeps the tokens in memory only until the owner's signed
  `account.connect` approval. The transaction that accepts the approval stores
  them, encrypted. A flow that ends without one leaves no token behind.
- No answer, error, event, log line, review, digest or statement carries a token,
  a part of it, its length or its hash.
- The owner may send tokens again for the same flow until it reaches the review
  or ends, but not while the hub is checking earlier ones. The new tokens replace
  the earlier ones.

## Native handling

Rust's typed request never shows either token in `Debug` output, and its refusal
carries no submitted value. TypeScript's parse functions throw one
`SlackConnectRefused` with a fixed message, never the input or a member name.
Every TypeScript function that takes received bytes reads a copy of them and
clears that copy; clearing the received bytes is the caller's part.

The [generated schema](schemas/slack-connect-v1.schema.json) states the field
rules as patterns; byte caps and admission need the protocol checks. Shared
[Slack connect vectors](vectors/slack-connect/) pin both languages: `routes.json`
holds the route and its admission cases, `cases.json` the request and answer
cases. Every token in them is made up.
