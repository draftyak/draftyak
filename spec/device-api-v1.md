# Device API v1

This is the L2 contract consumed by the desktop's native code. It covers the
catalogue, pending/confirmed device status, reviews, challenges, signed envelopes,
device operations and ID-only events. It does not replace the hub's current
authorization, PIN locking, challenge consumption or trusted-window checks.

JSON request/response objects reject unknown members. ULIDs, hashes, instants,
canonical JSON, statement signatures and base64url follow [Encodings](README.md).
Byte caps apply to the **received bytes**, before JSON or statement parsing;
ordinary outer JSON may contain whitespace. A route with request `none` refuses
any body, including an empty byte string. A successful length check alone does
not make a value a valid payload.

`checkRouteRequestBytes` and `checkRouteResponseBytes` check the received cap once,
then strictly parse and validate the shape and route's statement type. Legal JSON
number encodings are accepted even when their canonical form would be longer.
The value-based `checkRouteRequest` and `checkRouteResponse` helpers use canonical
JSON length as a convenience when received bytes are unavailable.

## Route catalogue

`DEVICE_API_ROUTES` gives the same table in TypeScript and Rust, followed by the
device operations below. `known` means known and non-revoked with role `device`;
confirmation means confirmed in the current hub epoch and non-revoked. A pending
device holds no effective capability.
`requiredCapability(kind)` is `admin` for `admin.v1` and its admin kinds, otherwise
`approve` for the listed device statement/record kinds; unknown kinds are refused.

| ID | Method/path | Authority | Request/cap | Answer/cap |
|---|---|---|---|---|
| status | `GET /device/v1/status` | known device, pending or confirmed | none | DeviceStatus / 1 KiB |
| bootstrap | `POST /device/v1/bootstrap` | pending sidecar-window claimant, bootstrap not done | BootstrapRequest / 1 KiB | confirmed desktop DeviceStatus / 1 KiB |
| pairing-window | `POST /device/v1/pairing/windows` | confirmed approve | PairingWindowRequest / 1 KiB | PairingWindow / 2 KiB |
| send-review | `GET /device/v1/outbox/<id>/snapshot` | confirmed approve | none | SendReview / 1 MiB |
| new-operation | `POST /device/v1/operations` | confirmed requiredCapability; pair-confirm also canConfirm | OperationRequest / 4 KiB | OperationCreated / 1 KiB |
| operation-review | `GET /device/v1/operations/<id>` | confirmed requiredCapability | none | OperationReview / 1 MiB |
| challenge | `POST /device/v1/challenges` | confirmed requiredCapability; pair-confirm also canConfirm | ChallengeRequest / 1 KiB | Challenge / 32 KiB |
| send-approval | `POST /device/v1/approval/send` | confirmed approve | approval.send.v1 SignedEnvelope / 32 KiB | Accepted / 1 KiB |
| pair-confirmation | `POST /device/v1/pair-confirmations` | confirmed approve and canConfirm | pair-confirm.v1 SignedEnvelope / 32 KiB | Accepted / 1 KiB |
| login | `POST /device/v1/login` | confirmed approve | login.v1 SignedEnvelope / 32 KiB | Accepted / 1 KiB |
| consent | `POST /device/v1/consents` | confirmed approve | consent.v1 SignedEnvelope / 32 KiB | Accepted / 1 KiB |
| agent-session | `POST /device/v1/agent-sessions` | confirmed approve | agent-session.v1 SignedEnvelope / 32 KiB | Accepted / 1 KiB |
| admin | `POST /device/v1/admin` | confirmed admin | admin.v1 SignedEnvelope / 32 KiB | Accepted / 1 KiB |
| sync-pause | `POST /device/v1/sync/pause` | confirmed organize | SyncPause / 1 KiB | SyncPause / 1 KiB |
| events | `GET /device/v1/events` | confirmed read | EventsRequest / 1 KiB | EventFrame / 64 KiB |

The events socket upgrades with WebSocket subprotocol `draftyak.events.v1`.
The conditional host contract adds its exclusive role and host frames later;
ordinary device routes do not accept a host peer. Other routes for inbox, drafts,
outbox lists/actions, settings and audit are hub-request contracts. Claim exchange,
scheduling summaries, code relay and the Slack tokens retain their own contracts.

## Requests and status

- DeviceStatus is `{deviceId,epoch,confirmed,capabilities,testUpstreams}`. Both
  booleans are required. Capabilities are unique, in read/draft/organize/approve/
  admin order; pending status has `[]`, confirmed status a nonempty set. Hosts
  never appear in this status set. `testUpstreams` must be displayed by clients.
- BootstrapRequest is `{pin}`; the result is confirmed with exactly the desktop
  preset. Bootstrap is not a signed or self-confirming pair statement.
- PairingWindowRequest is `{role,pin}`; PairingWindow is `{pairingCode}` with the
  `draftyak-pair:v1:` prefix and at most 1,000 characters. Existing pairing proof
  and bootstrap-secret derivation are reused, not defined again here.
- OperationRequest is `{kind,ids}` for a registered admin kind, or
  `{kind:'pair-confirm',ids:[candidate],preset}`. A kind in `ADMIN_REVIEW_KINDS`
  names exactly the IDs its admin record needs, and beside them a wanted value
  that the hub can't know (below); every other admin kind takes at most 100
  distinct ULIDs. The hub creates login, consent and session records itself;
  devices cannot create those kinds.
- OperationCreated is `{id}`. SyncPause is `{paused:boolean}`. Accepted is
  `{kind,id}`, with the signed route's statement type and accepted record id.
- OperationSecret is `{secret}`: 1–8,192 visible ASCII characters, U+0021 to
  U+007E, so one byte each. A space, a line break, another control or a
  non-ASCII character is refused, never trimmed. OperationSecretHeld is `{id}`,
  the operation's id.
- Every PIN body holds 6–64 ASCII digits, with no final CR, LF or Unicode line
  separator. Confirmation's caller must hold approve and every granted preset
  capability. The server checks this at operation creation, challenge and signed
  confirmation. Desktop/mobile/CLI presets fit role device only.

## Operation secrets

An operation may need a secret that the owner types or pastes into the trusted
window. The device sends it once, with the `operation-secret` route of
[Device operations](#device-operations), before the operation's challenge. The
body never says what the secret is for; the operation's own record does.

Each secret's contract says when it comes. So far there are two, and both come
after the review: an AI provider's API key on `tool.secret-set`, whose review
shows where the key will go, and the new PIN on `security.pin-change`. A tool's
URL secret will have to come before the review, because the hub learns what that
review must show only by trying the secret: the URL's answer. The contract that
adds one also says what the review answers until then, and names the facts it may
show. A Slack workspace's two tokens don't use this route: the device sends them
before the operation exists, with the call of
[Slack connect v1](slack-connect-v1.md).

- An operation that the hub doesn't know, that another device created or that
  takes no secret is `NOT_FOUND`. One that has ended is `STALE`, and so is one
  that already holds its secret: the first secret stays.
- Until an operation that takes a secret holds it, its challenge is `STALE`.
- A device asks for that challenge only after its own call was answered with
  OperationSecretHeld. If no answer arrives, it can't know which secret the hub
  holds, if any, so it doesn't guess: it lets the operation expire and creates a
  new one.
- Until the signed statement is accepted, the hub holds the secret in memory
  only. The transaction that accepts it stores the secret encrypted, or of a new
  PIN only its Argon2 hash, for what the review named and nothing else.
- An operation ends when its statement is accepted, when it expires, and when
  the hub locks or restarts, the epoch changes or the device is revoked. The hub
  then drops its copy in memory but keeps the operation's record for at least a
  day, so a late call is `STALE`, not `NOT_FOUND`. A device that the route is no
  longer open to gets `FORBIDDEN` first.
- No answer, error, event, log line, review, digest or statement carries the
  secret, a part of it, its length or its hash. The one exception is a fact that
  a contract lets the review show, such as the host of a URL secret.
- Only the desktop's native code calls this route. The main window's page never
  receives the secret.

## Reviews and challenges

SendReview is `{id,snapshot,contentHash,flags,flagsHash,state,stateReason,
requiredUsers,expiresAt}`. State/reason use the existing outbox definitions;
`stateReason` may be null. The content/flags hashes are recomputed from that exact
snapshot and flag list. Required users form a nonempty distinct list, including
the owner as enforced by the consuming approval service.

OperationReview is `{id,kind,digest,subject,expiresAt,remainingMs}`. Its digest is
SHA-256 of the subject's JCS and remainingMs is 0–120,000. Pair-confirm's
subject is `{candidate,name,role,transportSpkiSha256,signingKey,preset,capabilities,sas}`.
Its exact capability array equals its preset and its role fits that preset.
The signing key must be a canonical P-256 approval SPKI.
`sas` is the hub's comparison code for the candidate, from the reveal that held
([Pairing v1](pairing-v1.md) section 9): exactly six ASCII digits, leading zeros
kept. The digest covers it; the signed `pair-confirm.v1` statement doesn't carry
it. No other request, answer or frame of this API carries it.

The `agent-session` review uses the existing strict `AgentSessionReviewSubject`:
`{principal,account,toolClass,authorization}`. Principal is a grant or token ULID;
toolClass is read, draft or organize. Session authorization selects exactly
900,000, 3,600,000 or 28,800,000 milliseconds. One-call authorization selects
`tools/call` or `resources/read`, a parameters digest, exactly 600,000 milliseconds
and `singleUse:true`; its review also carries a fixed tool name or canonical
data-resource URI as `target`. Tool targets must match their registered class;
resource reads require read class and a conversation, message, draft or
send-request resource, excluding guide and UI resources. These records are
created through the existing MCP flow, not OperationRequest.

ChallengeRequest currently has these strict members:

- `{kind:'approval.send.v1',id,flagsAcked}`, with existing sorted unique flag codes;
- `{kind:'pair-confirm.v1',id}`;
- `{kind:'admin.v1',id}`, whose id is the pending admin operation;
- `{kind:'agent-session.v1',id}`.

Challenge is `{kind,id,statement}` for the same members. Statement is unpadded
canonical base64url of canonical JCS bytes, at most **16,384 decoded bytes**
(21,846 characters). Check decoded length before parsing the named type.
16,384 passes the length gate and 16,385 fails; arbitrary bytes at the boundary
still fail typed-statement validation. The hub supplies identity, epoch, nonce,
iat/exp and the existing statement lifetime, never a caller-authored opaque body.

Before asking for the PIN and signing exactly those bytes,
`checkChallenge(challenge,review,request,{hub,device})` requires matching outer
kind/id, review id and pinned hub/device, then:

- Send: outbox equals request id; both hashes equal the review; flagsAcked equals
  the request; the schedule equals `sendWindow(snapshot,iat)`; all required ack
  codes are present. The snapshot's hub, epoch and outbox each equal the
  statement's independently.
- Pair: the review is pair-confirm; candidate, role, transport pin and signing
  key match its subject; capabilities equal the selected preset; the role fits
  that preset.
- Session: the review is agent-session; session equals the review/request ID;
  principal kind and ID, account, tool class and the complete signed
  authorization match the subject. The existing session matcher compares the
  selected duration or one-call method, parameters digest, TTL and single-use
  flag. Session review/challenge and signed submission require a current
  confirmed device with approve; they do not apply pair-confirm's preset rule.
- Admin: the review's kind is one of `ADMIN_REVIEW_KINDS`; op equals the
  request and review ID; kind and digest equal the review's. A
  `security.device-capabilities` subject must not name the signing device, and
  the hub and epoch of a `security.key-rotate` subject equal the statement's.

The session review digest covers `target`, but the signed authorization has no
target member. The consuming producer must derive the target from the same
immutable validated parameters whose digest is signed. A same-class target
change with a recomputed review digest is not independently detectable by the
shared matcher. Current principal/account rights, signature and PIN checks,
freshness and atomic one-call consumption remain runtime duties. The grant starts at
hub acceptance of the signed statement, never at the challenge expiration.

Login and first-admin review/challenge members are added with their pending
subjects by their own contract items. The consent extension adds its own members
when its contract exists. Catalogue literals do not create
those subjects or allow an unknown statement body. Unavailable types fail closed.

Admin reviews exist only for `ADMIN_REVIEW_KINDS`: `plugin.install`,
`plugin.upgrade`, `account.connect`, `account.disconnect`, `account.mode-full`,
`policy.routing-loosen`, `policy.auto-draft-enable`, `tool.secret-set`,
`access.bind-address-add`, `access.advertised-addresses-set`,
`security.device-capabilities`, `security.pin-change`, `security.key-rotate`,
`data.export`, `data.backup`, `ai.credential-connect` and
`ai.credential-disconnect`. Each is an OperationReview member of that kind with
the digest and remainingMs rules above.
Its subject is the immutable pending record that `admin.v1` binds through
`digest`, built from the hub's own records when the operation is created. The
request's IDs are `[registryId,to.versionId]` for both plugin kinds,
`[account]` for the account kinds and `data.export`, `[account,instance]` for
the policy kinds, `[instanceId]` for `tool.secret-set`, `[device]` for
`security.device-capabilities`, `[instance]` for the AI kinds and `[]` for the
address kinds, `security.pin-change`, `security.key-rotate` and `data.backup`.
Four kinds also carry the wanted value, while the hub reads everything else from
its own records: `access.bind-address-add` an `address`,
`access.advertised-addresses-set` its `addresses` and `data.export` its
`recipient`, in their subject's form, and `security.device-capabilities` its
`capabilities`, the whole set the device should hold, nonempty, unique and in
read/draft/organize/approve/admin order. OperationRequest refuses any other count,
a missing wanted value and every other member for these kinds, so the hub answers
`INVALID_REQUEST`.

An ID that the hub has no record of is `NOT_FOUND`. A well-formed request can
still make no valid subject from the hub's current records: an address that was
added before or would be the ninth, an unchanged list, a set the device can't be
widened to, a key for an instance whose endpoint isn't `https`, an export of a
chat account by a hub that can't make one yet, or another new key for a hub that
has changed its key 4,096 times. The hub then creates nothing and answers `STALE`.

- Plugin kinds have the closed subject
  `{v:1,intent,registryId,pluginId,ownerUserId,epoch,from,to}`.
  The registry, owner and version ids are ULIDs; request ids are exactly two
  distinct ULIDs in registry/candidate order. They select DATA for the original
  producer to retain and compare, not permission or a candidate grant.
  `pluginId` is nonempty well-formed UTF-8 text of at most64 bytes; version and
  App-version text have the same rule with128 bytes. Epoch is a nonnegative
  safe integer. The original producer retains its own plugin allowlist.
  `from` is null or the exact selected
  `{versionId,version,registryGeneration,state}`, with state
  staged/disabled/quarantined and generation1 through MAX_SAFE_INTEGER-1.
  `to` is `{versionId,version,registryGeneration,appVersion,inventoryDigest,
  manifestDigest,egressDigest,sendDigest,surfaceDigest}`. Its prospective
  generation is a positive safe integer; each digest is lower-case SHA256 hex,
  except required `sendDigest` may be null when the genuine kind permits it.
  No member may be omitted or defaulted, including `surfaceDigest`.
  For `plugin.install`, intent install with null from proposes generation1;
  intent install with an actual staged from keeps its version id/version and
  proposes g+1. Intent re-enable instead requires disabled or quarantined from,
  keeps its version id/version and proposes g+1. For `plugin.upgrade`, intent
  is upgrade, from is required, both candidate version id and version differ,
  and the prospective generation is g+1. Registry id differs from candidate
  version id. Existing staged selection is never described as absence.
  The complete subject, including intent and both selections, is digest-bound;
  its epoch must equal the signed admin statement's epoch. Its authentic
  candidate/surface provenance, owner/current-state checks and accepted-operation
  transaction remain obligations of the original producer. Parsing this DATA
  supplies none of them and adds no plugin.enable kind or running authority.
- `account.connect`: `{v:1,channel,account,ownerUserId,alias,mode,
  historyLimitDays,disclosureVersion,pluginInstanceId}`, with `address` for an
  email account or `teamId` and `selfUserId` for a chat one. `account` is the
  ULID reserved for the new account. Mode, history (1–365 days) and disclosure
  version are the owner's choices, and the provider's own answer gives the
  address, team and user. The record holds no credential, and the issuer checks
  the credentials, plugin version and disclosure again at acceptance.
- `account.disconnect` and `account.mode-full`:
  `{channel:'email',account,alias,address,createdAt}` or
  `{channel:'chat',account,alias,teamId,selfUserId,createdAt}`, copied from the
  account; a chat `teamId` is null when the account has none. The owner can
  rename the alias; only the provider sets the address, team and user. Both
  kinds use these subjects, so kind alone tells their statements apart.
- `tool.secret-set`: `{v:1,intent,instanceId,configurationRevision,pluginId,
  providerName,endpoint,profile}`, the AI provider instance an API key is
  entered for. `intent` is `set` when the instance has no key and `replace` when
  it has one. `configurationRevision`, a positive safe integer, is the revision
  of the instance's settings that the review shows. `pluginId` has the
  manifest's id form, in at most 64 characters, and `providerName` is a
  [display name](pairing-v1.md#2-the-payload). `profile` is `messages-api-v1`,
  `responses-api-v1` or `chat-completions-v1`. `endpoint` is the full address,
  not the provider's base address, that the profile's draft requests go to with
  the key. It has at most 2,048 characters in one form: `https`, a host as the
  address kinds below write it, a port only if it isn't 443, and a path of ASCII
  letters, digits and ``-._~!$&'()*+,;=:@/`` with no `.` or `..` segment. User
  information, an escape, a query and a fragment are refused, and so is `http`,
  on the owner's own machine and network too, because anyone on the way could
  read the key. The form can't tell a key in the path from a path, and the review
  shows the path as it is, so the settings screen warns against putting a key
  there. At the challenge and at acceptance every member must still match the
  instance, or the hub answers `STALE`.

  The hub sends the stored key only to `endpoint` and, for the profile's other
  calls such as a model list, to the same scheme, host and port. When the
  instance's plugin, profile or endpoint changes, the hub deletes the key, and
  the owner enters it again in a new operation. Any other change, such as the
  model, keeps it. Removing a key is never an admin operation. Any other secret
  this kind may take, such as a tool's URL secret, needs its own subject.
- `policy.routing-loosen`: that account subject with `{instance,providerName,
  profile,endpoint,destination,training:'no-train',disclosureVersion,
  acknowledgements}`: one account's mail or messages may also go to this one AI
  provider instance. `destination` is `local-network`, `cloud-no-train`, `cloud`
  or `cloud-consumer-plan`, as the hub itself classifies the instance.
  `responses-plan-v1`, a provider that the owner signs in to, is taken only with
  `cloud-consumer-plan`. Outside a consumer plan, `cloud-no-train` is only a
  provider's own fixed address that the hub knows for the profile, together with
  the owner's declaration in `training`; every other public address is `cloud`,
  whatever the owner declared. `training` is the owner's declaration that the
  provider doesn't train on what it gets; one that may train is refused.
  `acknowledgements` lists what the owner confirms by signing, in this order and
  only what is needed: `training-off` for a chat account and for
  `cloud-consumer-plan`, that training on this content is turned off, and
  `provider-named` for a chat account, that the window named the provider. For a
  mail account outside a consumer plan, the signed `training:'no-train'` is the
  training confirmation that the hub stores. It isn't listed among the
  acknowledgements, so that each record has one form. `local` is the default and
  needs no consent, so it is refused, as are `mcp-client` and `cloud-tool`, which
  need their own subjects.
- `policy.auto-draft-enable`: that account subject with `{instance,providerName,
  profile,endpoint,destination,disclosureVersion}`: what is new in the account
  gets a suggested draft without the owner asking each time, so its content goes
  to this provider by itself. It never sends anything. `destination` is only
  `local` or `cloud-no-train`, and `profile` is never `responses-plan-v1`, because
  automatic drafting doesn't use a provider that the owner signs in to. With
  `cloud-no-train` the owner's routing consent for the same account and instance
  must be in force as well, when the operation is created, at the challenge and at
  acceptance, or the hub answers `STALE`. Taking that consent back ends automatic
  drafts there. Another provider for the same account needs a new operation and
  takes the place of the one before.
- Both policy kinds name two different IDs, the account and then the instance; a
  subject whose `instance` is its `account` is refused too. `providerName` is a
  [display name](pairing-v1.md#2-the-payload), `profile` is a profile of the
  manifest's `ai-http` providers and `disclosureVersion`, from 1, is the version
  of the disclosure text that the trusted window shows. `endpoint` is where the
  content will go, in the one form `tool.secret-set` has above. For `local` and
  `local-network` it may also start with `http`, whose own port is 80; a cloud
  destination needs `https`. Turning automatic drafts off, or taking a routing
  consent back, is a tightening and never an admin operation.
- `access.bind-address-add`: `{current,address}`: one more address where devices
  may connect to the hub, and the at most seven that an admin added before it,
  without the hub's own loopback address. Each is one IP address with a port from
  1,024, never a name, and never `0.0.0.0` or `[::]`, which would open every
  interface. If another program on the hub's computer uses that port when the signed
  statement arrives, the hub adds nothing and answers `STALE`, but the operation
  stays open. So after a `STALE` an app reads the review again: if that still
  answers, the port is taken, and the person frees it or chooses another one.
- `access.advertised-addresses-set`: `{current,addresses}`: the whole
  `advertisedAddresses` setting before and after, each at most eight addresses in
  the order that devices try them. Pairing codes carry them, so they decide where
  a new device looks for the hub. An empty list means that nothing is set, and
  the two lists differ.
- Both address kinds write `host:port` in pairing-v1's grammar (section 2), but
  IPv6 only in RFC 5952's form and, except for `::1`, never from the reserved
  `::/8`, which holds `::`, the IPv4-mapped and IPv4-compatible addresses and
  NAT64's well-known prefix. So an address has one spelling, and no list repeats
  one. Neither record lets a device in without pairing.
- Before it creates either operation, and so before anyone types a PIN, the hub
  checks the wanted addresses against its own rules and answers `INVALID_REQUEST`
  when one in the form above breaks them. It never listens at a link-local address
  or at one set aside for a special use, such as documentation or a cloud's
  metadata service. It advertises an IP address only if an admin added it with
  that port, and a name only if an added address has its port, so never port 443,
  because the added ones start at 1,024. All advertised addresses together must
  fit into one pairing code of at most 1,000 characters.
- `security.device-capabilities`: `{device,name,transportSpkiSha256,signingKey,
  pairedAt,current,capabilities}`: the target's ULID, name, transport pin,
  approval key and pairing time, the set it holds and the set it will hold. Both
  sets are nonempty, unique and in read/draft/organize/approve/admin order, and
  the new set strictly contains the current one; narrowing is never an admin
  operation. The new set never adds `approve`, which only an existing approver's
  `pair-confirm.v1` gives after the SAS comparison (pairing-v1 section 10), and
  adds `admin` only to a device that already holds `approve`. So a device
  without `approve`, such as every mobile device in the MVP, can gain only read,
  draft or organize. The new set is the owner's stored request for that
  device, which grants nothing by itself.
- `security.pin-change`: `{scope:'pin',ownerUserId,pinVersion}`: whose PIN
  changes, and the version of it, from 1 through MAX_SAFE_INTEGER-1, that the
  change replaces, so the record is of no use after another change. The new PIN,
  6–64 ASCII digits, travels as the operation's secret and never stands in a
  request, a subject, a digest or a statement. The hub stores only its Argon2
  hash. A new PIN of another form is `INVALID_REQUEST`, and the operation still
  waits for its secret. The statement is signed with the PIN that is still in
  force. A forgotten PIN isn't changed this way: that is recovery.
- `security.key-rotate`: `{keyUse:'identity',hub,newHub,epoch,devices}`: a new
  identity key for the hub. `hub` and `newHub` are its ID now and afterwards, each
  the SHA-256 of an identity key's SPKI DER, the `hid` that devices pin. They
  differ, and the window shows both as it shows a hub's ID at pairing
  ([Pairing v1](pairing-v1.md) section 3). `epoch` is the hub's current one, which
  the change keeps. `devices`, at least 1, counts the confirmed devices that will
  have to follow ([Hub key changes](#device-operations)), the signing one included.
  Before the PIN the window also says that every message waiting for its approval,
  its time or a retry will need a new approval. The record has no number for them,
  because more can come in until the operation is accepted.
  The request names no key: the hub makes it before the review, so the digest binds
  exactly the key that the owner sees, and drops it if the operation ends without
  being accepted. Only a confirmed device can ask for this operation and sign it,
  with the PIN; the command line can't.
- `data.export`: `{scope:'export',channel:'email',account,alias,address,
  recipient}` or `{scope:'export',channel:'chat',account,alias,teamId,selfUserId,
  recipient}`: one account, with its provider's address or ids as in
  `account.disconnect`, and the age public key its files are encrypted to.
  `recipient` is `age1` and 58 lower-case Bech32 characters. Whoever holds the
  matching secret key can read all of the account's messages in them, so the record
  names the key; a secret key and every other recipient form are refused. This
  contract checks only the written form, so the hub checks the Bech32 checksum
  before it creates the operation, answering `INVALID_REQUEST` if it is wrong, and
  the executor checks it again before it reads any message. The folder is chosen
  natively and is not part of the record, and the hub hands the files to no device
  but the one that signed.
- `data.backup`: `{scope:'backup'}`, Back up now's encrypted hub backup. The save
  location is chosen natively and is not part of the record.
- `ai.credential-connect`: `{instance,name,flow,enablePlan,account}`: the AI
  instance to sign in and the name the hub shows for it, where the sign-in runs,
  whether it turns plan usage on, and the address of the account the hub knows
  for it, null on a first sign-in or when it knows none. `flow` is `hub`, in a
  browser on the hub's machine, or `transfer`, on this desktop, which hands the
  credential to the hub. The request is `{kind,ids:[instance]}` and carries
  neither `flow` nor `enablePlan`. The hub sets both itself when it builds the
  subject, and the review shows them, so the owner approves the values the hub
  will use. A request that carries either member is refused as `INVALID_REQUEST`.
- `ai.credential-disconnect`: `{instance,name,account}`, the AI instance to sign
  out, its name and the same address or null. Both AI kinds are for a provider
  that the owner signs in to; `tool.secret-set` covers a typed API key. Neither
  subject holds a host, and neither grants anything by itself.

No subject member holds a credential, secret key, PIN or code.

The hub creates admin operations only for these kinds, and only once it can carry
them out: a subject grants nothing by itself. It issues the challenge
and accepts the statement only for these kinds and only from the device that
created the operation. At the challenge and at acceptance, each subject member
that describes the account or device (for a device: name, keys, pairing time and
current set), the address kinds' `current`, the PIN's version and every member of
a `security.key-rotate` subject must still match the hub's records, the prepared
key included. For the policy kinds so must the instance's name, profile and
endpoint, its destination as the hub classifies it at that moment, and the
declared training posture. Automatic drafts with `cloud-no-train` still need their
routing consent. For the AI kinds the instance must still exist, and its `name`
and `account` must still match. The target device must be confirmed in the current
epoch and not revoked, and `account.mode-full` needs a read-only account. If any
of this doesn't hold, the hub answers `STALE`.
`canGrant(capabilities,subject)`, in TypeScript and Rust, holds when the signer
holds `admin` and every capability of the new set; the hub checks it at operation
creation, challenge and acceptance, and the trusted window checks it before asking
for the PIN. No device changes its own capabilities. The hub carries out an
accepted operation from its stored record alone and delivers a backup or an
export only to the device that signed. Every other admin kind stays closed until a
contract adds its subject.

SignedEnvelope is only `{statement,signature,pin}`. Its statement is unchanged
from the challenge and must parse as the signed route's type. Signature is
canonical unpadded base64url of exactly 64 bytes; signature verification and
single-use/current-authority checks remain with the consuming native/hub flow.

## Device operations

These routes continue the catalogue: `DEVICE_API_ROUTES` holds them after
`events`, in this order. Each needs a peer with role `device`, confirmed in the
current epoch and not revoked, that holds the capability shown. None takes a
signed statement, and only DeviceRevocationRequest holds a PIN.
`DEVICE_API_ROUTE_ERRORS` lists the codes each can answer once the hub knows the
route. Too many or too long headers are `TOO_LARGE` on each of them, because the
hub checks headers first. `NOT_FOUND` is also the answer of a hub that doesn't
serve the route yet.

| ID | Method/path | Authority | Request/cap | Answer/cap | Errors |
|---|---|---|---|---|---|
| device-revocation | `POST /device/v1/devices/revoke` | confirmed approve and the PIN | DeviceRevocationRequest / 1 KiB | DeviceRevocation / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, PIN_INVALID, PIN_LOCKED, UNAVAILABLE |
| recovery-status | `GET /device/v1/recovery` | confirmed read | none | RecoveryStatus / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, UNAVAILABLE |
| recovery-cancel | `POST /device/v1/recovery/cancel` | confirmed approve | RecoveryCancelRequest / 1 KiB | RecoveryCancelled / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| listener-status | `GET /device/v1/listeners` | confirmed admin | none | ListenerStatus / 4 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, UNAVAILABLE |
| listener-removal | `POST /device/v1/listeners/remove` | confirmed admin | ListenerRemovalRequest / 1 KiB | ListenerRemoved / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| backup-file | `GET /device/v1/operations/<id>/backup` | confirmed admin, and the device that signed the operation | none | BackupFile / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, UNAVAILABLE |
| backup-part | `POST /device/v1/backup/parts` | confirmed admin, and the device that signed the operation | BackupPartRequest / 1 KiB | BackupPart / 1 MiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, STALE, UNAVAILABLE |
| operation-secret | `POST /device/v1/operations/<id>/secret` | confirmed admin, and the device that created the operation | OperationSecret / 32 KiB | OperationSecretHeld / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, STALE, UNAVAILABLE |
| export-status | `GET /device/v1/operations/<id>/export` | confirmed admin, and the device that signed the operation | none | ExportStatus / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, UNAVAILABLE |
| export-part | `POST /device/v1/export/parts` | confirmed admin, and the device that signed the operation | ExportPartRequest / 1 KiB | ExportPart / 1 MiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, STALE, UNAVAILABLE |
| export-cancel | `POST /device/v1/export/cancel` | confirmed admin, and the device that signed the operation | ExportCancelRequest / 1 KiB | ExportCancelled / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| hub-key-rotations | `POST /device/v1/hub-key/rotations` | confirmed read | HubKeyRotationsRequest / 1 KiB | HubKeyRotations / 4 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| plugin-disable | `POST /device/v1/plugins/disable` | confirmed admin | PluginDisableRequest / 1 KiB | PluginDisabled / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, STALE, UNAVAILABLE |
| backup-cancel | `POST /device/v1/backup/cancel` | confirmed admin, and the device that signed the operation | BackupCancelRequest / 1 KiB | BackupCancelled / 1 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| message-link | `POST /device/v1/messages/link` | confirmed read | MessageLinkRequest / 1 KiB | MessageLink / 8 KiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| attachment-part | `POST /device/v1/attachments/parts` | confirmed read | AttachmentPartRequest / 1 KiB | AttachmentPart / 1 MiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, TOO_LARGE, UNAVAILABLE |
| plugin-package | `GET /device/v1/operations/<id>/plugin` | confirmed admin, and the device that created the operation | none | PluginPackage / 1 MiB | INVALID_REQUEST, FORBIDDEN, NOT_FOUND, UNAVAILABLE |

**Revocation.** DeviceRevocationRequest is `{device,pin}`: the device to revoke,
which may be the asking one, and the PIN of the approver who asks. A device the
hub has no record of is `NOT_FOUND`. The last approver can revoke itself only
while a recovery is in progress; otherwise the answer is `FORBIDDEN`.
DeviceRevocation is `{revoked,reapproval}`. `revoked` is false when the device
had been revoked before, and `reapproval` is then 0; otherwise it counts the
approved, scheduled or retrying messages that need approval again. The hub closes
the revoked device's connections either way; a device that revokes itself gets its
answer first. A new revocation sends the other devices a `devices.changed` event
with the revoked device's id.

**Recovery.** A zero-approver recovery ([Pairing v1](pairing-v1.md) section 10)
starts and completes only on the hub's own trusted surfaces. No route of this
API does either; a device can only see it and stop it. RecoveryStatus is
`{recovery}`: null when none is in progress, otherwise
`{id,state,startedAt,remainingMs,lapsesAt}`. `remainingMs`, 0–86,400,000, is the
hub running time still to pass, and `state` is `ready` exactly when it is 0,
otherwise `waiting`. At `lapsesAt`, which is later than `startedAt`, a recovery
that nobody completed ends. RecoveryCancelRequest is `{}`: it names no recovery,
so a device with an old view still stops the one in progress. RecoveryCancelled
is `{cancelled}`, false when none was in progress. Cancelling takes no PIN,
because it only keeps access from being given. The alert is the
`recovery.changed` event with the recovery's id, sent when one starts, becomes
ready, is cancelled, completes or lapses; a device then reads the status. The
event of a lapse can come later than `lapsesAt`.

**Listeners.** Besides its own loopback address, the hub listens for devices only
at addresses an admin added. ListenerStatus is `{listeners}`: at most eight of
`{id,address,port,state,reached}`, no id twice and no address twice with the same
port. `address` is an IPv4 address in dotted decimal without leading zeros, its
first octet 1 to 223, or an IPv6 unicast address in RFC 5952's form; never a
name, a zone or brackets. From the reserved `::/8`, which holds `::` and the
mapped, compatible and well-known NAT64 forms of an IPv4 address, only `::1` is
allowed. `port` is 1,024–65,535. `state` is `listening`, or why the hub can't
listen there: `denied`, `address-missing`, `in-use` or `failed`. `reached` says
whether a device has connected there since the hub began to listen, because a
firewall that drops connections leaves no other trace. ListenerRemovalRequest is
`{id}`, and ListenerRemoved `{id}` repeats it. An id that isn't in the status is
`NOT_FOUND`. Removal takes no PIN, because it only takes access away. It closes
the connections made there, so a device that used that address can lose the
answer; it reads the status over another one. A removal sends no event: a client
reads the status when it opens the screen that shows the addresses, and again
after its own change. Adding an address remains a signed `admin.v1` operation.

**Backup delivery.** An accepted `data.backup` operation makes one encrypted
file, for the device that signed it and no other. The `<id>` and every `id` here
is that operation's. BackupFile is `{state:'preparing',id,device}` while the hub
makes the file, then `{state:'ready',id,device,byteLength,sha256,remainingMs}`:
the size and SHA-256 of the whole file, and how long the hub still keeps it if no
other part is fetched. `device` is the device that signed. Before it asks for a
part, a device requires `checkBackupFile(file,{operation,device})`: the operation
it signed and its own id.

BackupPartRequest is `{id,offset}` and BackupPart `{id,offset,data}`, with the
file's bytes from that offset in unpadded canonical base64url. The parts go in
order from offset 0. Each holds exactly 524,288 bytes, the last one the rest. The
hub answers the next part, or the one before again, however often its answer is
lost; any other offset, or a file still in preparation, is `STALE`.
`checkBackupPart(part,request,file)` holds only for exactly the part asked.

The hub keeps a ready file for an hour, and each part that it answers starts the
hour again, so that a large backup also arrives over a slow line. At the latest
24 hours after the operation was accepted the file is gone. It can wait that long
because it is encrypted. `remainingMs`, 1 to 3,600,000, always tells the time to
the nearer of these two ends. The hour counts only while the hub's computer is
awake, so a download that its sleep interrupts can go on. The 24 hours count by the
calendar clock, and a clock that is set back never makes them longer.

After the last part the device compares the SHA-256 of all parts with `sha256`. It
deletes what it saved when a check fails or the download stops before that. Once
the two match, the device has its backup, and only then does it ask at an offset
equal to `byteLength`: `data` is empty, and the hub deletes its own copy. A lost
answer or `NOT_FOUND` to this last request changes nothing for the device.

BackupCancelRequest is `{id}`, and BackupCancelled `{id}` repeats it. The hub
stops a backup that it is still making and deletes what it made of it, a finished
file too, before it answers. From then on the operation has no file, so whatever
the device still asks about it, another cancellation too, is `NOT_FOUND`. When the
hub can't delete the file yet, the answer is `UNAVAILABLE`: the backup has ended
all the same, and the hub deletes the rest later by itself, at the latest at its
next start. A device whose answer was lost, or that got `UNAVAILABLE`, asks again
until the answer is BackupCancelled or `NOT_FOUND`. It cancels only after it has the
answer to its statement: before that the hub answers `NOT_FOUND`, and the backup would
still start. Cancelling takes no PIN, because it only takes something back.

The hub makes one backup at a time. While one is `preparing`, it creates and
accepts no other `data.backup` operation and answers `UNAVAILABLE`. A finished file
that still waits for its device holds up the other devices in the same way, while a
new operation of the same device takes its place. So a device cancels as soon as the
person stops the backup or the file can't be saved, and doesn't leave the file to
its end.

`NOT_FOUND` is the one answer for an operation the asking device didn't sign, one
that has no file, and a file that was fetched, was cancelled, could not be made or
ran out of time. The hub checks the device itself on every request, so a
confirmation that ended after the approval refuses the rest of the file with
`FORBIDDEN`.

**Export delivery.** An accepted `data.export` operation makes files for the
device that signed it and no other, each encrypted to the record's `recipient`. A
mail account has two: `mbox` holds the messages whose bodies the hub has stored,
and `metadata` describes every message the hub knows of the account. A chat
account has one: `messages`, a line of JSON for every message that the hub has
stored, with its text. The `<id>` and every `id` here is that operation's.
ExportStatus is one of:

- `{state:'preparing',id,device,messages,bodies}` from the acceptance on, while the
  hub works: how many messages it has read so far, and how many of them it has the
  body of. Both are 0 until it has read the first one. For a chat account they are
  always the same number.
- `{state:'ready',id,device,messages,bodies,files,remainingMs}`. The counts are
  final now: the messages in `metadata`, and those of them in `mbox`; for a chat
  account both are the messages in `messages`. `files` has the size and SHA-256 of
  each whole file. For a mail account it is
  `[{file:'mbox',byteLength,sha256},{file:'metadata',byteLength,sha256}]`, always
  both and in this order, and for a chat account
  `[{file:'messages',byteLength,sha256}]`. A file has at most 1,074,790,400 bytes:
  1 GiB before encryption, and 1 MiB for what encryption adds. `remainingMs` is how
  long the hub still keeps the files if no other part is fetched.
- `{state:'failed',id,device,reason}`: the export has ended, and the hub answers no
  part of it any more. `reason` is `recipient` when the key is not a valid age key,
  `limit` when the account holds more than an export may, `cancelled` when the
  device cancelled it or one of the events below ended it, and otherwise
  `unavailable`.

`device` is the device that signed. No event tells it of a new state, so it asks
again. Before it asks for a part, a device requires
`checkExportStatus(status,{operation,device,channel})`: the operation it signed, its
own id and the record's `channel`. So the export of a mail account never has the
file of a chat account, nor the other way round.

ExportPartRequest is `{id,file,offset}` and ExportPart `{id,file,offset,data}`,
with that file's bytes from that offset in unpadded canonical base64url. The parts
go in order, each file from offset 0, and all of `mbox` before the first one of
`metadata`. Each holds exactly 524,288 bytes, the last one of a file the rest. The
hub answers the next part, or the one before again, however often its answer is
lost; any other part, or an export that isn't ready, is `STALE`. Nothing is asked
at the end of `mbox`: that is `STALE` too.
`checkExportPart(part,request,status)` holds only for exactly the part asked.

The hub keeps the ready files for an hour, and each part that it answers starts
the hour again, so that a large export also arrives over a slow line. At the
latest 24 hours after the operation was accepted the files are gone. They can wait
that long because they are encrypted. `remainingMs`, 1 to 3,600,000, always tells
the time to the nearer of these two ends. Both count as for a backup. The answer
`failed` stays for an hour.

After the last part of a file the device compares the SHA-256 of its parts with
`sha256`. It deletes everything that it saved of the export when a check fails or
the download stops before the end. Once every file matches, the device has its
export, and only then does it ask for the last file, `metadata` or `messages`, at
an offset equal to its `byteLength`: `data` is empty, and the hub deletes all the
files. A lost answer or `NOT_FOUND` to this last request changes nothing for the
device.

ExportCancelRequest is `{id}`, and ExportCancelled `{id}` repeats it. The hub
stops an export that is still running and deletes what it made of it, finished
files too, before it answers. The state is then `failed` with `cancelled`; an
export that had failed before keeps its reason. When a file can't be deleted yet,
the answer is `UNAVAILABLE`. The export has ended all the same, as its state then
shows, and the device can cancel it again. Cancelling takes no PIN, because it only
takes something back.

An export, a ready one too, also ends when the device that signed is revoked or
loses `admin`, when the exported account is disconnected, and when the hub is
locked, paused or restarted. The hub then deletes the files, and the state is
`failed` with `cancelled`; after a restart the hub knows nothing of the export any
more. A file that the hub can't delete at once, or that a crash left, never keeps an
export open or blocks the next one: the hub tries again later and at its next start.

The hub makes one export at a time. While one is `preparing`, it creates and
accepts no other `data.export` operation and answers `UNAVAILABLE`.

`NOT_FOUND` is the one answer for an operation the asking device didn't sign, one
that has no export, and an export that was fetched, ran out of time or ended with
a restart of the hub. The hub checks the device itself on every request,
so a confirmation that ended after the approval refuses the rest of the files with
`FORBIDDEN`.

No member names a folder, a file name or an address: the app chooses where the
files go and what they are called. A message stands in no answer except as the
encrypted bytes of a part. These forms grant nothing by themselves, and a hub that
doesn't serve the routes yet answers `NOT_FOUND`.

**Hub key changes.** An accepted `security.key-rotate` operation gives the hub a
new identity key, and so a new ID. The hub answers the signer first. Then it serves
a certificate with the new key, closes every connection and ends every pairing
window, whose code names the old ID. A device that has pinned the old ID can't
connect any more. It follows by itself, once it has proof that the key it pinned
chose the new one.

Every snapshot and every approval names the hub's ID, so a message proposed before
the change can't be sent after it. The write that accepts the operation therefore
ends every message that waits for its approval, its time or a retry. The message
becomes `NEEDS_REAPPROVAL` with the reason `policy`, since no reason is about the
hub's key, and its unused approvals end with it. Its draft can be changed and sent
for approval again, under the new ID. A message whose account can't send any more
may end for that reason instead. A message that is being sent, or whose outcome
isn't known, isn't touched, but it is never tried again on its old approval.

If ending one of these messages fails, the hub accepts nothing and keeps its key.
Only a message whose own stored data is damaged doesn't hold the change up: it
stays as it is, since it can be neither approved nor claimed, before the change or
after it.

HubKeyRotationsRequest is `{hub}`: the ID the device has pinned, or the one that
the records it already has lead to. HubKeyRotations is `{rotations,more}`: the
changes after that ID in the order they were made, at most 4, and whether others
follow, which only a full answer can say. A record is
`{oldKey,statement,signature}`: the SPKI of the outgoing key, since a device holds
only its hash; the `hub-key-rotate.v1` statement ([Approval v1](approval-v1.md)) as
base64url of its canonical JCS bytes, at most 512 characters; and the outgoing key's
signature. The hub keeps the record of every change it made, at most 4,096. Asked
about its present ID it answers an empty list, and `NOT_FOUND` for an ID that it
never had.

A device connects with its pin first, at every address it knows. Where none
answers with the pinned key but a server proves another one, it may do this:

1. It opens a connection of a kind of its own. It shows its certificate as always
   and doesn't compare the pin, but keeps the SHA-256 of the key that the server
   proved in the handshake. It sends this route's request and no other, and
   believes nothing it reads.
2. While `more` is true it asks for the records after the last one, up to 4,096 in
   all and only ever from a server that proves the same key.
3. It requires `checkHubKeyChain(rotations,{hub,epoch,server})`, in TypeScript and
   Rust, of all records together: `hub` is its pin, `epoch` the one it was paired
   in and `server` the hash from step 1. The first outgoing key must hash to the
   pin, and every other to the ID that the record before it led to. Each
   signature must be the outgoing key's, over a statement that names that key's
   ID, this epoch and the use `identity`. No key may come twice, and the last new
   key must be the one that the server proved. There are 1 to 4,096 records.
4. Only then does it replace its pin with `server`, in one atomic write that
   touches nothing else, and connects as usual. The write requires that the stored
   pin and epoch are still the `hub` and `epoch` of step 3. If another attempt or a
   new pairing has changed them, the device drops the result and starts again.

Otherwise it changes and deletes nothing. It treats each server that proves another
key on its own and goes on to the next address. Where none leads to the hub, it
says what it knows:

- The records are complete and don't pass step 3: another hub answers there.
- `NOT_FOUND` or `FORBIDDEN`: it may have to be paired again, because a restore
  gives the hub its older key back and ends every confirmation. Any server can
  answer that here, so it proves nothing.
- Anything else, such as `UNAVAILABLE`, a timeout or a broken connection: it can't
  tell yet and tries again later. Many devices ask at once right after a change.

The epoch is what refuses an old record after a restore. Devices then pair with the
older key again, in a new epoch, while the hub from before the restore, or whoever
has its files, can still prove the key that followed. So a restore has to start an
epoch that the hub was never in, also when one backup is restored twice. A new epoch
ends every confirmation, and the hub confirms a device only in the epoch that the
answer to its last claim named ([Pairing v1](pairing-v1.md) section 8). So a device
from before the restore pairs again first, and each record that a confirmed device
still needs was made in the epoch it was paired in.

This covers only DraftYak's own restore. Files that another program puts back bring
the older key in the old epoch, and the hub can't notice it. A device from before a
restore still accepts the records of its old epoch, so it is paired again before it
is used.

A server in the middle that answers with its own key learns the device's public
certificate, by which it can recognise the device again, and the ID it has pinned.
It learns nothing else and can't use the handshake at the hub, because the device
signed it for that server's key alone. It can't make a record without the pinned
key, and records it saw elsewhere are no use, because they don't end at a key that
it can prove. One thing a change can't undo: whoever has stolen the outgoing key can
answer as the hub to every device that still pins that key or one before it, also
when the hub has changed its key since, and lead it to a key of their own. After a
theft, every such device is paired again.

No event announces a change. The closed connections already make every connected
device look, a device that was away has to follow the same way, and an event could
get lost and would prove nothing.

**Switching a plugin off.** One request switches off one plugin: a mail or chat
channel or an AI provider. It takes no PIN, because it only takes something away,
and it is no admin kind, so it has no operation, review or challenge. Switching
the plugin on again stays a signed `plugin.install` with intent re-enable.

PluginDisableRequest is `{registryId,versionId,registryGeneration}`: the selection
that the person saw in the plugin list, in the forms of the plugin subjects above.
The two ids are different ULIDs, and the generation is 1 through
MAX_SAFE_INTEGER-1. PluginDisabled is `{registryId,versionId,registryGeneration}`:
the same two ids and the generation after the change, which is the asked one
plus 1. A device believes an answer only if `checkPluginDisabled(answer,request)`
holds; any other is about another plugin, version or generation.

A `registryId` for which the hub has no selection is `NOT_FOUND`. Otherwise the
current selection decides:

- It is the asked one and isn't off: the hub switches the plugin off, at the next
  generation.
- It has the asked version, is off and has exactly the next generation: the plugin
  was switched off since, and nothing else has changed. The hub gives the same
  answer again and changes nothing, so a device whose answer was lost asks again.
- Anything else is `STALE`, and nothing changes: another version or generation, a
  plugin that was off already when the person saw it, and one that the hub has
  quarantined, whatever generation the request names. A quarantined plugin never
  becomes one that is merely off: a quarantine that the hub has decided but couldn't
  store yet is stored before it answers, and as long as that fails it answers
  `UNAVAILABLE`.

When a plugin goes off, its processes end at once. Its accounts neither fetch nor
send, and an AI provider writes no drafts. Every message of these accounts that
waits for its approval, its time or a retry ends and needs a new approval:
`NEEDS_REAPPROVAL` with `plugin_quarantined`, the only reason there is for a
plugin. One that is being sent isn't touched. A damaged message, and one whose
account can't send any more, are treated as in a hub key change. Stored mail,
sign-ins and settings stay. The other devices hear of the change through the
`plugins.changed` event with the `registryId`, as of any other change of a
selection.

While the plugin is off, the guarded claim ([Approval v1](approval-v1.md)) takes no
message of its accounts, so no send starts. That holds even if the hub can't end one
of the messages at once: its answer stands, and it tries again before the plugin can
be switched on. A message that is approved while the plugin is off waits too. It can
be sent once the plugin is on, needs a new approval if its time ends first, and may
end like the others before that.

Before the app sends the request it shows the plugin's name, which accounts stop
fetching and sending, that waiting messages need a new approval, that stored mail
and sign-ins stay, and that switching the plugin on again needs the PIN. It asks
once and has no default button. Neither form has a member for a name, a path or an
address.

**A link in a message.** The page that shows a message gets each of its links as a
number and a host, never as an address, and it can't open one. The app does that:
the page names the message, the number and the host that it shows, and the app asks
the hub for the address, shows it to the person and opens it only if they agree.
Only native code calls this route. The page has no operation for it, and the app
gives it no address.

MessageLinkRequest is `{messageId,link}` and MessageLink `{messageId,link,address}`.
A device believes an answer only if `checkMessageLink(answer,request)` holds: it is
about the asked message and link. The app also requires that the address has the
host that the person saw.

`link` is a number that the hub gave, 1 to 512. The hub counts a message's
addresses when it reads the message, in the order in which they first appear, and
one number stands for one address. Two links to different pages of one host
have two numbers. After 512 addresses the others get no number: their links are
shown but can't be opened. Every view of the message uses these numbers, as text and
formatted, and a page doesn't count by itself. If the hub reads the message anew,
the numbers can change, which is one reason to compare the host.

`address` has at most 4,096 characters and is an `http` or `https` address as the
URL standard writes it: a host in lower case, which is an IP address as a listener
has it (an IPv6 one in brackets) or a DNS name of labels with letters, digits, `-`
and `_`, with or without a final dot; a port only if it isn't the scheme's own; and
then `/` and whatever follows, in visible ASCII. A label has 1 to 63 characters, and
the name at most 253 without its final dot. A name doesn't end in a number, because
URL parsers read such a name as an IPv4 address. No segment of the path is `.` or
`..`, with `%2e` or `%2E` counted as a dot, because URL parsers resolve such a segment
and open another page. An apostrophe in the query is written as `%27`. User
information is refused, so is every other scheme. The signs ``"<>\^`{|}``, which that
standard leaves in a query or a fragment, are written as escapes. A link that has no
such form is shown but can't be opened.

`NOT_FOUND` is the one answer for a message that the hub doesn't have or this device
may not read, a number without a link, and a link whose address the hub doesn't
have. It doesn't say which. The route takes no PIN, because it only reads. An address
can hold a secret, such as the one in a link that resets a password, so neither side
writes one into a log, an error or the audit log.

**An attachment of a mail.** The hub lists a mail's attachments with its text, each
with its name, type, size and SHA-256 as the hub found them in the mail. The page
shows that list and never gets a file's bytes. When the person saves one, the page
names the message, the attachment and its place in the list, because two attachments
with the same bytes can have different names. The app reads the list from the hub
itself, lets the person choose the file in the system's own window and then fetches
the bytes. Only native code calls this route.

AttachmentPartRequest is `{messageId,sha256,offset}` and AttachmentPart
`{messageId,sha256,offset,data}`, with the attachment's bytes from that offset in
unpadded canonical base64url. `sha256` is the one from the list, so a request means
the same bytes even if the hub has read the mail anew and lists it in another order.
Two attachments with the same hash are the same bytes. `offset` is a multiple of
524,288 below the size. Each part holds exactly 524,288 bytes, the last one the
rest, and an empty attachment has one empty part at 0. A request changes nothing on
the hub: the parts can be asked for in any order, and again when an answer was lost.
`checkAttachmentPart(part,request,size)`, with the size from the list, holds only for
exactly the part asked. An attachment has at most 36,700,160 bytes (35 MiB), as many
as the largest mail that the hub reads.

The hub decodes the attachment from the mail that it has stored, and before it
answers the first part it compares size and SHA-256 with its list. It decodes an
attachment once for all of its parts, and one attachment at a time. While it is busy
it answers `UNAVAILABLE`, so a device asks again after a pause before it gives up.
`NOT_FOUND` is the
one answer for a message that the hub doesn't have or this device may not read, a
hash that isn't in the message's list, and an offset at or past the end. When the
hub has the list but not the mail any more, or the two don't match, the answer is
`UNAVAILABLE`. Reading the message again makes the hub fetch the mail where it can.

A file from a mail can harm the computer. So the app only saves it and never opens
it: it takes the name from the mail only as a suggestion, without anything that could
leave the chosen folder or hide what kind of file it is, writes to an unfinished file
beside the chosen place, compares the SHA-256 of all parts with `sha256`, and only then
gives the file its name. Where the system has a mark for files from the internet, the
app sets it on the unfinished file, before that gets its name. If a check fails or the
person stops, it deletes what it wrote.

**The package behind a plugin's review.** The review of `plugin.install` and
`plugin.upgrade` names the plugin's manifest, its hosts, its way to send and its files
only by their hashes. Before the person enters the PIN they have to see what is behind
these hashes, so the app asks for it once it has the review. Only native code calls
this route.

PluginPackage is `{id,manifest,inventory}`: the operation's id and two documents, each
as the UTF-8 bytes of its canonical JSON in unpadded canonical base64url. `manifest` is
the plugin's [manifest](plugin-manifest-v1.md) exactly as its package declares it, at
most 262,144 bytes. `inventory`, at most 393,216 bytes, is a PluginInventory
`{name,version,integrity,entry,files}`: the package's npm name and version, `sha512-`
with the base64 of its archive's SHA-512, the file that the hub starts, and 1 to 1,024
of `{path,bytes,sha256}`. The files stand in the order of their paths, compared by code
unit, each once, and `entry` is one of them.

The app believes an answer only if `checkPluginPackage(answer,review)` holds with the
review that it shows. The answer has the review's id. Each document is canonical, and
the SHA-256 of its bytes is the review's `manifestDigest` or `inventoryDigest`. The
manifest has the review's `pluginId` as its `id` and the version of `to`. Its `egress`
has the `egressDigest`, and its `send` the `sendDigest`, which is null exactly if the
manifest has no `send`. The inventory has the version of `to` as well. The check doesn't
cover the manifest's own contract. The app checks that itself: an unknown member or
value, or a hidden character, counts as something it can't show.

What the plugin is and may do, the window reads only from these two documents: the
package with its version and SHA-512, and what
[Plugin manifest v1](plugin-manifest-v1.md#pins-and-install-review) lists for an install.
From the review it also shows what changes: whether the plugin is installed, gets another
version or is switched on again, and, unless `from` is null, the version and state so
far. So the person sees that a plugin was in quarantine, or that it goes back to an older
version. All of this holds for an upgrade and for switching a plugin on again too.

Two points of that list are in neither document nor in the review: the provenance and
the spawn command. For a plugin that comes with the app, the window says so and shows
`entry`, the file that the hub starts. For any other plugin these two points count as
something the app can't show. A profile in `egress` stands for fixed hosts, so the app
names them itself. If there is anything the app can't show, such as a profile it doesn't
know, it says so and never asks for the PIN. The tools that the plugin has reported stay
a hash, the `surfaceDigest`.

`NOT_FOUND` is the one answer for an operation that the hub doesn't know, that has
ended, that another device created or that is of another kind. The hub answers with
the documents of the very version that the operation would switch on, never with those
of a newer one, and with `UNAVAILABLE` when it can't read them. The route changes
nothing, so the app can ask again.

## Events and failures

EventsRequest is `{after:cursor|null}`. Cursor is opaque ASCII, up to 512
characters. EventFrame is ready `{type:'ready',cursor}`, event
`{type:'event',cursor,kind,ids}`, or reset `{type:'reset',reason}`. Event kind is
1–64 characters matching `[a-z][a-z0-9.-]*` across the complete string; final
CR/LF/U+2028/U+2029 are refused. IDs are at most 100 distinct ULIDs. Reset reasons
are `cursor_expired`, `epoch_changed`, `resync_required`. Streams start with ready
or reset; reset ends the stream. Received frames are capped at 65,536 bytes.

An event names a kind and IDs, never a text, a name, an address, a time or a reason. A
client that gets one reads again what it shows. It doesn't have to know the kind: an
unknown one counts as a change somewhere, so the client goes on with the stream and its
cursor and reads again. A hub can therefore send a new kind to every client.

`outbox.held` says that an approved send can't go out for now. Its IDs are `[account]`
when the hold is on the whole account, and `[account,item]` when it is on one outbox item.
The hub sends it once for each reason of a hold while the hold lasts, never for each new
try. The list of planned sends says why a send is held and since when. No event says that
a hold is over. `heldSend`, in Rust `held_send`, reads the IDs. An event with none, or
with more than two, is only a change, like one of an unknown kind.

Error bodies hold only `{code}`. `DEVICE_API_ERRORS` fixes the status pairing:
400 INVALID_REQUEST; 403 FORBIDDEN, PIN_INVALID, SIGNATURE_INVALID, CODE_MISMATCH,
POLICY_DENIED; 404 NOT_FOUND; 413 TOO_LARGE; 429 PIN_LOCKED; 409
CHALLENGE_INVALID, ACK_REQUIRED, STALE, LOCAL_TIME_MISMATCH, WINDOW_UNAVAILABLE,
DRAFT_LOCKED, SCHEDULE_LIMIT; 503 SCHEDULING_UNAVAILABLE, UNAVAILABLE. No error
body adds input, a key, PIN, typed code or diagnostic member.

The [generated schema](schemas/device-api-v1.schema.json) describes the strict
shapes; hashes, received-byte limits, identity matching, exact preset/role and
stream sequencing also require these protocol validators. Shared
[device API vectors](vectors/device-api/) pin both language implementations.
