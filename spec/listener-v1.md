# Listener v1

> **Status: draft.** Until the M1 gate, M1 items may change this file; after it, it changes only through contract PRs, under the versioning rule in [README.md](README.md).

`channel_listen` asks a channel plugin to hold the provider's event connection for up to ten minutes, long after the call has answered. A listener is the authority for that time: the parent issues it, bounds it and ends it. An ordinary call's sockets, streams and requests still end when that call returns.

The source is `packages/protocol/src/listener-v1.ts`. The generated [schema](schemas/listener-v1.schema.json) holds the shapes, and the [vectors](vectors/listener/lifecycle.v1.json) the cases every implementation judges alike, including the rules JSON Schema can't express.

## Names

- `ListenerRef` is `{version: 1, id}`. `id` is 32 fresh random bytes as 43 characters of canonical unpadded base64url. The parent draws one for each `channel_listen` call. Without entropy, or when the ID equals one it still tracks, it doesn't send the call.
- `ListenerSocketReceipt` is `{listener, socketId}`: a provider socket and the listener that owns it. `socketId` is the ID `host/ws.open` returned.
- A reference is a name, not a credential. The parent looks it up in its own records, which tie it to the exact child channel, plugin instance, account, reviewed code and policy, and to the call it was issued for. Nothing the plugin says establishes any of these.

## The call

```text
request = {leaseMs, listener, predecessor?, adoptSockets?}
result  = {leaseMs, listener, adoptSockets?}
```

- `leaseMs` is a whole number from 1,000 to 600,000. The result may grant less than the request, never more.
- `listener` is the candidate this call may turn into a listener. The result repeats it.
- `predecessor` marks a renewal and names the listener to replace. It differs from the candidate. While a listener is current, every call names it; without one, a call names none. A child that holds another view of the current listener answers `TRANSIENT`, and nothing changes.
- `adoptSockets` lists 1 to 64 of the predecessor's open sockets that the candidate takes over, each once. When it is absent, no socket is carried over. The result repeats the list in the same order. The bound covers the list on the wire; how many sockets a listener may hold is the parent's own limit. The parent's list decides: a child also takes over a socket it doesn't know, such as one whose `host/ws.open` it gave up on.

A result says that setup succeeded. It activates nothing.

There is no listener without a reference: both directions refuse a bare `{leaseMs}`, and a plugin built against the earlier contract declares another `schemaDigest`.

## The lease

The grant counts from the moment the parent sent the call, on the parent's monotonic clock: the deadline is that moment plus the granted `leaseMs`. Setup spends the lease, and neither the arrival of the answer nor anything later restarts it. The parent commits only before the deadline: a 1,000 ms grant answered after 999 ms leaves 1 ms, and after 1,000 ms it leaves nothing. A child's own timer is a hint that can end work early and never extends a lease.

## The decision

```text
disposition     = {controlId, status: "active", adoptedSocketIds?}
                | {controlId, status: "refused" | "retired"}
acknowledgement = {controlId, status}
```

- `active` says the parent has committed the candidate. `adoptedSocketIds` repeats the sockets of the request, all of them and in the same order. The parent has replaced the predecessor by then, so a child that can't follow closes the channel instead of acknowledging: when the sockets differ, when it never answered that call or when it has given the candidate up since. The new listener then ends with the channel.
- `refused` says the candidate never became a listener. While the channel is open, every candidate the parent has sent gets one `active` or one `refused`, also when its call failed, timed out or was cancelled. One that was never sent gets neither.
- `retired` says an active listener has ended. One that a renewal replaced gets none, because its successor's `active` already says so.
- `controlId` is 32 fresh random bytes for each disposition, in the encoding of a listener ID. The child repeats it with the status, so an acknowledgement can neither precede its disposition nor stand for another one. It grants nothing.

[Host channel v1](host-channel-v1.md#listener-frames) defines the frames that carry a reference, a disposition or an acknowledgement.

## What the parent enforces

- **One current, one pending.** An instance has at most one current listener and one pending candidate. Another `channel_listen` is refused before it is sent, and changes neither. Once a candidate's call is sent, the pending place stays taken until its disposition is acknowledged or the channel has closed, so a child that never acknowledges is stopped, not waited for.
- **Commit.** Before the deadline, the parent checks that the answer belongs to the call it sent and matches it, that the call wasn't cancelled, that account, code and policy are unchanged, that the predecessor is still current, or that no listener is if the call named none, and that each listed socket is open and owned by the predecessor. Then it replaces the predecessor and moves exactly the listed sockets in one step. If any check fails, nothing moves.
- **Failed renewal.** The predecessor keeps its sockets and its original deadline.
- **End.** At its deadline, on revocation, on a change of account, code or policy, or when its channel closes, a listener ends with its sockets, streams and requests, a socket that is still opening included. A refused candidate ends the same way, with everything it opened. An ended listener never comes back: not through a late answer, a late acknowledgement, a renewal naming it or a reused ID.
- **Replacement.** A committed renewal ends its predecessor too: the sockets it didn't take over close, and streams and fetches stop. Only an acknowledgement, a change or a close the parent had already admitted may still finish, within the predecessor's own deadline. One that fails or doesn't finish in time does so alone: a socket that was taken over stays open.
- **Resources.** Active, pending and ending listeners all count towards the parent's finite limits until their connections are really closed. This contract sets none of those numbers.

## What it doesn't promise

A reference shows which grant a request presents, not which code in the plugin presents it. Code in the same process can use the active listener's reference, within that listener's account, policy, sockets and deadline. The schemas, vectors and SDK checks describe the contract; only the parent's own records enforce it.
