export interface Proof {
	readonly file: string;
	// A test's own title. A group's title proves nothing: single tests could leave the group.
	readonly title: string;
}

export type Clause = { readonly id: string } & (
	| { readonly state: "proven"; readonly tests: readonly Proof[] }
	// byHand: what a person still has to do once the test exists.
	| {
			readonly state: "missing";
			readonly item: string;
			readonly gap: string;
			readonly byHand?: string;
	  }
	// The tests are all there, and only a person's part is open.
	| { readonly state: "pending"; readonly tests: readonly Proof[]; readonly byHand: string }
	| { readonly state: "postponed"; readonly until: string }
);

const proven = (id: string, ...tests: readonly (readonly Proof[])[]): Clause => ({
	id,
	state: "proven",
	tests: tests.flat(),
});

const missing = (id: string, item: string, gap: string, byHand?: string): Clause => ({
	id,
	state: "missing",
	item,
	gap,
	byHand,
});

const pending = (id: string, byHand: string, ...tests: readonly (readonly Proof[])[]): Clause => ({
	id,
	state: "pending",
	byHand,
	tests: tests.flat(),
});

const postponed = (id: string, until: string): Clause => ({ id, state: "postponed", until });

const titlesIn =
	(file: string) =>
	(...titles: readonly string[]): Proof[] =>
		titles.map((title) => ({ file, title }));

const broker = titlesIn("apps/hub/test/plugins/broker/host-fetch.test.ts");
const brokerPaths = titlesIn("apps/hub/test/plugins/broker/channel/profiles.test.ts");
const brokerRules = titlesIn("apps/hub/test/plugins/broker/channel/decision.test.ts");
const labelChange = titlesIn("apps/hub/test/plugins/broker/channel/label-change.test.ts");
const pluginRequests = titlesIn("plugins/channel-gmail/test/broker-profile.test.ts");
const renderer = titlesIn("apps/hub/test/outbox/renderers/gmail-rfc5322.test.ts");
const scheduler = titlesIn("apps/hub/test/outbox/scheduler.test.ts");
const schedulerHeavy = titlesIn("apps/hub/test/outbox/scheduler.heavy.test.ts");
const fakeGmail = titlesIn("packages/fakes/test/gmail.test.ts");
const fakeGmailFields = titlesIn("packages/fakes/test/gmail-fields.test.ts");
const fakeOAuth = titlesIn("packages/fakes/test/google-oauth.test.ts");

const systems = "Windows, Apple silicon and Ubuntu 24.04";

// What proves each clause of docs/roadmap/m5.md, in the order of its three tables. A clause without
// a short id goes by the first cell of its row. A test that covers half of a clause leaves it
// missing. The change that adds the last test names the clause's tests and makes it proven, or
// pending while a person still has to do something; verify:m5 fails until no clause is missing.
export const clauses: readonly Clause[] = Object.freeze([
	missing("D01", "M5.1", "the plugin has no manifest, entry or process contract"),
	missing("D02", "M5.18", "no connection asks for the full mode or checks its grant"),
	missing(
		"D03",
		"M5.1, M5.20",
		"the broker's read-only rules are tested; the API, the app and scheduling are not",
	),
	proven(
		"D04",
		brokerPaths(
			"classifies exact Gmail me profile GETs as read on both approved hosts",
			"keeps profile reads within the literal user path and existing hosts",
			"does not classify profile requests under other methods as reads",
		),
		brokerRules(
			"allows a read with only the allowlisted plugin headers",
			"allows organize only on a full-mode gmail-v1 account",
			"passes classification denials through without disabling the plugin",
			"denies invalid methods and non-canonical URLs",
			"refuses method override headers and invalid header lists",
		),
		labelChange(
			"passes for the inbox, for unread and for the owner's own labels, one way at a time",
			"fails without a change, and for a change both ways at once",
			"needs a batch to name up to a thousand different messages",
			"fails with a query and for anything but an object",
		),
		broker(
			"passes the label changes of the Gmail plugin on as they are",
			"denies any other label change before it looks Gmail up, and records only who asked",
		),
		pluginRequests(
			"let through everything the plugin requests for a full account, unchanged",
			"let through exactly the label changes that the plugin plans",
		),
	),
	proven(
		"D05",
		renderer(
			"matches the independently pinned ASCII MIME and entire outer-wire hash",
			"binds the exact frozen thread ID in JSON metadata without changing MIME",
			"parses back two actual frozen attachment byte sequences in the original order",
		),
	),
	missing("D06", "M5.16", "only the fake tells a sending limit from a concurrency limit"),
	missing("D07", "M5.9", "only the fake tells a concurrency limit from a sending limit"),
	missing("D08", "M5.18, M5.20", "the hub has no Google sign-in, and the app relays no code"),
	missing("D09", "M5.18", "the hub has no Google sign-in and no callback"),
	postponed("D10", "the headless distribution, after the pilot"),
	missing("D11", "M5.20", "no connection wizard"),
	missing("D12", "M5.20", "no disclosure step, so no browser or native case"),
	missing("D13", "M5.18, M5.20", "no default alias"),
	missing("D14", "M5.18", "the fake can grant any scopes; nothing in the hub checks them"),
	missing(
		"D15",
		"M5.4, M5.6",
		"the plugin's side is tested; its pages never go through the hub's sync",
	),
	missing(
		"D16",
		"M5.9",
		"the 30-second poll, its backoff and overlap are tested; separate counts of reads and sends are not",
	),
	missing("D17", "M5.16", "the pre-flight reads nothing from Gmail"),
	missing("D18", "M5.16", "no read before a claim or a retry"),
	missing(
		"D19",
		"M5.3",
		"dropping a stored body is tested; the 90-day rule and fetching it again are not",
	),
	missing(
		"D20",
		"M5.11",
		"plans and answers are tested in packages/gmail-mutations; the durable state, the refusal across accounts, denied labels and one answer for missing and forbidden mail are not",
	),
	missing("D21", "M5.17", "no lookup after an uncertain send"),
	missing(
		"D22",
		"M5.17",
		"neither lookup exists",
		"the owner's live Gmail run, which decides between the two (ADR 0010)",
	),
	missing("D23", "M5.15", "the renderer is given a Date; no claim stores one before it sends"),
	missing(
		"D24",
		"M5.15",
		"the renderer is given a Message-ID; no claim stores one before it sends",
	),
	missing("D25", "M5.16", "no read of the thread before a claim"),
	missing(
		"D26",
		"M5.16",
		"the two-second rule is tested; no Gmail send, restart or retry goes through it",
	),
	missing("D27", "M5.15", "the plugin reads Gmail's answer; the hub stores nothing of it"),
	missing("D28", "M5.15", "the app doesn't show the result"),
	missing("D29", "M5.16, M5.17", "only the fake has such a draft; the hub never meets one"),
	missing("D30", "M5.16", "no count of a day's sends and no warning"),
	missing("D31", "M5.16", "no warning"),
	missing(
		"D32",
		"M5.10, M5.14",
		"the 30-day deadline, its notice and the reconnect are tested; no other length and no place that shows it",
	),
	missing("D33", "M5.14", "nothing revokes a grant at Google"),
	missing("D34", "M5.14", "no purge of an account"),
	missing("D35", "M5.13", "the mbox writer is tested in packages/mime; no encrypted export"),
	missing("D36", "M5.19a", "messages/batchModify isn't checked against the discovery document"),
	proven(
		"D37",
		fakeGmail(
			"scripts Date and Message-ID replacement without changing body octets",
			"models long sending and concurrency 429s without a send or real wait",
		),
	),
	missing(
		"D38",
		"M5.19a",
		"the scheduled draft is tested; one that Gmail sends as a new message isn't",
	),
	proven(
		"D39",
		fakeOAuth(
			"returns deterministic synthetic tokens and the requested bound callback state",
			"uses an independent S256 known answer and WebCrypto oracle without outbound fetch",
			"enforces client secret and code client binding",
			"scripts every permitted companion and forbidden returned Gmail scope without deciding caller admission",
			"expires codes and access/refresh tokens exactly at injected deadlines",
			"rotates refresh tokens once and isolates their client binding",
			"revokes earlier consents and rotated tokens for one client, leaving the next consent fresh",
			"serves the same protocol over its loopback listener and records an allowlisted synthetic header",
			"enforces the literal 16 KiB boundary with received-prefix/hash refusal evidence",
		),
	),
	missing("A01", "M5.1", "the plugin never runs in a process of its own"),
	missing(
		"A02",
		"M5.6",
		"the fakes are tested alone; no sync, send or account of the hub uses them",
	),
	missing("A03", "M5.18", "nothing refuses a connection without gmail.modify"),
	missing("A04", "M5.5", "the plugin reports the 404; no rescan with an interruption or a restart"),
	missing("A05", "M5.18, M5.20", "the broker refuses; the API and the app have no case"),
	missing("A06", "M5.14", "no purge, so no canary"),
	proven(
		"A07",
		renderer(
			"matches the independently pinned ASCII MIME and entire outer-wire hash",
			"binds the exact frozen thread ID in JSON metadata without changing MIME",
		),
	),
	missing("A08", "M5.20", "no connection wizard, so no browser case"),
	missing("A09", "M5.16", "no scheduled Gmail reply goes from its approval to a request"),
	missing("A10", "M5.16", "no Gmail send waits for a long 429"),
	missing("A11", "M5.16, M5.17", "only the fake has such a draft; the hub never meets one"),

	missing("Unit and boundary inputs", "M5.1 to M5.20", "many of these items have no code yet"),
	missing(
		"Real-process integration through `--test-upstreams`",
		"M5.6",
		"no hub process syncs or sends with Gmail",
	),
	missing(
		"Process-mode channel contracts under production flags",
		"M5.1",
		"the plugin has no entry that a process could start",
	),
	missing(
		"Chromium, WebKit and axe; native capability tests",
		"M5.20",
		"no browser or native case for Gmail",
	),
	proven(
		"Gmail and Google OAuth Hono fakes need no credentials",
		fakeGmail(
			"uses the exact logical provider host without any outbound fetch",
			"serves under-cap bytes and the same oversize refusal through its loopback listener",
			"uses the shared loopback listener and preserves credential value redaction",
		),
		fakeOAuth(
			"uses an independent S256 known answer and WebCrypto oracle without outbound fetch",
			"returns deterministic synthetic tokens and the requested bound callback state",
			"serves the same protocol over its loopback listener and records an allowlisted synthetic header",
			"preserves raw targets and complete admitted/refused evidence over real loopback",
		),
	),
	missing(
		"Three-OS process and credential lifecycle",
		"M5.1, M5.10, M5.14",
		"the plugin has no process; no test refreshes or revokes while the hub is locked",
		`the installed app on ${systems}`,
	),
	missing(
		"Three-OS storage and scheduling",
		"M5.13 to M5.16",
		"no purge, export or scheduled Gmail send",
		`a schedule across real sleep on ${systems}`,
	),
	missing(
		"Three-OS owner procedure",
		"M5.22",
		"no owner's guide to parse or rehearse",
		`the procedure on ${systems}`,
	),
	proven(
		"Gmail validation uses vendored discovery",
		fakeGmail(
			"pins discovery bytes and independently checks request and response schemas",
			"the independent oracle refuses altered methods, paths, query fields and send bodies",
		),
		fakeGmailFields("matches the technical field graph of every supported discovery response"),
	),
	missing(
		"Fake provider Date is controlled",
		"M5.19a",
		"the fake's Date is tested; the hub's use of it for Gmail isn't",
	),
	missing(
		"Fake Gmail models web-UI scheduled mail",
		"M5.19a",
		"the scheduled draft is tested; one that Gmail sends as a new message isn't",
	),
	missing(
		"Model: edits and immediate/scheduled proposals at random times",
		"M5.16",
		"no model drives Gmail's adapter",
	),
	missing(
		"Model: valid/forged/replayed/expired/revoked/wrong-PIN/epoch/window statements",
		"M5.15, M5.16",
		"the verifier has its cases; none of them ends in a Gmail claim",
	),
	missing(
		"Model: ticks, clock jumps, per-OS suspend, hub-down and provider Date skew",
		"M5.16",
		"the clock rules are tested; no Gmail request is made under them",
	),
	missing(
		"Model: cancel/reschedule/send-now, inbound replies, mode/disconnect/quarantine/credential loss",
		"M5.14, M5.16",
		"no Gmail send that these could stop",
	),
	missing(
		"Model: two executors, every crash boundary and broker outcome",
		"M5.15, M5.17",
		"no executor sends through Gmail or looks for a lost send",
	),
	missing(
		"Model: two-machine restore and zero-approver recovery",
		"M5.14",
		"no restore of a Gmail account's credentials and schedules",
	),
	missing(
		"Invariant: one observed request matches one consumed approval and recomputed hash",
		"M5.15",
		"no approved content reaches the fake",
	),
	missing(
		"Invariant: no double consumption or send after deadline/edit/revoke/cancel",
		"M5.15, M5.16",
		"no race at a Gmail claim",
	),
	missing(
		"Invariant: no early claim, at most one effective request, one live item per draft",
		"M5.16",
		"the scheduler's rule is tested; no Gmail requests are counted",
	),
	missing(
		"Invariant: void/missed/late approval never becomes a late or immediate send",
		"M5.16",
		"no scheduled Gmail send",
	),
	missing(
		"Invariant: inbound and plugin/device-asserted facts can only hold",
		"M5.6, M5.16",
		"no Gmail message meets a scheduled send",
	),
	missing("Invariant: UNKNOWN never resends without re-approval", "M5.17", "no reconciliation"),
	missing(
		"Invariant: untrusted callers cannot reach SENDING or bind send time",
		"M5.15",
		"the broker's refusals are tested; no Gmail send stands behind them",
	),
	missing(
		"Invariant: SendPolicy deny cannot be overridden; owner participates in N-of-M",
		"M5.15",
		"the policy is tested; not at a Gmail claim",
	),
	proven(
		"Scheduling timers and 2^31/30-day limits",
		scheduler(
			"ticks through rows 2^31-2, 2^31-1, 2^31 ms and 30 days ahead, eligible exactly at notBefore",
			"drives planTick over rows 2^31 ms and 30 days ahead, ticking exactly at notBefore",
		),
		schedulerHeavy(
			"drives planTick over rows 2^31 ms and 30 days ahead with no overflow and no wait over 15 s",
		),
	),
	missing(
		"Scheduling verifier content/time hash and all refusal conditions",
		"M5.16",
		"no case for the 101st scheduled item or a draft's second live one",
	),
	missing(
		"DST gap/overlap refusal and shared TS/Rust vectors",
		"M5.16",
		"both languages pass the shared cases; no test of the time that the approval window shows",
	),
	missing(
		"Clock guard and missing Temporal behavior",
		"M5.16",
		"the rules are tested; no Gmail account is held for its server's Date",
	),
	missing(
		"Device/CLI cancel races and `DRAFT_LOCKED`",
		"M5.16",
		"the right to cancel is tested; the race and DRAFT_LOCKED are not",
	),
	missing("FakeGmail claim-time Date", "M5.15", "no claim sends to the fake"),
	missing(
		"FakeGmail differing read-back Message-ID",
		"M5.15",
		"the fake can change it; nothing stores what it answers",
	),
	missing(
		"FakeGmail multi-hour sending Retry-After near the deadline",
		"M5.16",
		"the fake can ask for the wait; no scheduled send meets it",
	),
	missing(
		"FakeGmail scheduled mail does not feed sent direction or reconcile",
		"M5.17",
		"only the fake has such a draft; the hub never meets one",
	),
	missing(
		"Channel pacing",
		"M5.16",
		"the two-second rule is tested; no concurrent Gmail claims or restart",
	),
	missing("Daily-limit and Testing-mode warnings", "M5.16", "neither warning exists"),
	missing(
		"Retention/backup canaries and restored schedules",
		"M5.14",
		"no canary in a Gmail account's data",
	),
	missing(
		"Footer immutability after approval",
		"M5.15",
		"a changed footer is refused; no test changes the setting after an approval",
	),

	missing(
		"Injected mail steers drafting",
		"M5.6",
		"no message of the Gmail plugin reaches a draft",
	),
	missing(
		"Header spoofing/Reply-To/auth-results/direction",
		"M5.6",
		"the rules are tested in packages/content; no message of the Gmail plugin goes through them",
	),
	postponed("Agent proposes an exfiltrating send", "MCP: M8 local, M9 remote"),
	postponed("Agent leaks or mutates mail", "MCP: M8 local, M9 remote"),
	missing(
		"Malicious plugin sends or alters a send",
		"M5.15",
		"the broker's refusals are tested; none of them answers a running plugin",
	),
	missing(
		"Canonicalization/header/body smuggling",
		"M5.1, M5.15",
		"the shared vectors and a pinned message exist; no second parser compares hostile ones",
	),
	missing(
		"Replay/edit/double-send/crash",
		"M5.15",
		"no executor sends through Gmail, so none can crash",
	),
	missing(
		"Early/late/duplicate scheduled send",
		"M5.16",
		"the scheduler's rules are tested; no Gmail requests are counted",
	),
	missing(
		"Stale approval after revoke/restore/lost credentials/read-only/new reply",
		"M5.16",
		"no Gmail claim that checks these again",
	),
	missing(
		"Schedule manipulation by agents or inbound mail",
		"M5.16",
		"no Gmail message meets a scheduled send",
	),
	missing("Restore rollback", "M5.14", "no restore of a Gmail account"),
	missing(
		"Stolen device/key or absent PIN",
		"M5.15, M5.20",
		"no Gmail send and no connection is refused for a missing PIN",
	),
	missing(
		"SSRF/OAuth mix-up/rebinding/CSRF/token-in-URL",
		"M5.18",
		"the broker's fixed hosts are tested; the hub has no Google sign-in",
	),
	missing(
		"Theft of disk/backups/logs",
		"M5.13, M5.14",
		"no encrypted export and no deletion canary",
	),
	missing("Vendor-policy breach", "M5.18, M5.20", "no disclosure and no check of a grant"),
	postponed("Injected mail steers lookups", "context tools, M7b"),
	postponed("Tool upstream receives or trains on inbox data", "context tools, M7b, and MCP, M8"),
	missing("Hostile HTML or compromised webview", "M5.20", "no Gmail case in a browser or the app"),
	missing(
		"Plugin escape, memory/Worker/inspector abuse or package substitution",
		"M5.1",
		"the Gmail plugin has no process or bundle yet",
	),
	postponed(
		"Shared OAuth AS, MCP prompts/resources/Apps/completion and SMS-specific threats",
		"M6b, M8, M8b and M9",
	),
	missing("Extension module weakens the gate", "M5.15", "no Gmail send meets a denying policy"),
	pending(
		"Test hooks and CI supply chain",
		"look at the required CI checks of the commit; M10.8's release guard checks the release",
	),
]);
