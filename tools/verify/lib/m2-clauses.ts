// A test that shows a clause: its file, and the title that the run has to report as passed.
export interface Proof {
	readonly file: string;
	readonly title: string;
}

export type System = "win32" | "linux" | "darwin";

// One thing that a clause asks for, in the words of the roadmap, and the tests that show it.
export interface Part {
	readonly part: string;
	readonly tests: readonly Proof[];
}

export type Clause = {
	readonly id: string;
	// What else its row said when this entry was settled, as the hash that the gate makes of it.
	readonly rest: string;
} & (
	| { readonly state: "proven"; readonly parts: readonly Part[] }
	| {
			readonly state: "waiting";
			// The backlog item that owes it, and what no test shows yet. The tests show a part.
			readonly item: string;
			readonly gap: string;
			readonly tests: readonly Proof[];
			// Test files that aren't there yet.
			readonly files?: readonly string[];
	  }
	// The words of the roadmap that postpone it, or that give it to another milestone.
	| { readonly state: "postponed"; readonly place: string }
	| { readonly state: "outside"; readonly place: string }
);

type Named = (name: string, ...titles: readonly string[]) => readonly Proof[];

const testsUnder =
	(folder: string): Named =>
	(name, ...titles) =>
		titles.map((title) => ({ file: `${folder}/${name}.test.ts`, title }));

const hub = testsUnder("apps/hub/test");
const cli = testsUnder("apps/cli/test");
const boundedFiles = testsUnder("packages/bounded-files/test");
const recorder = testsUnder("tools/egress-recorder/test");

const proven = (
	id: string,
	rest: string,
	...parts: readonly (readonly [part: string, ...tests: (readonly Proof[])[]])[]
): Clause => ({
	id,
	rest,
	state: "proven",
	parts: parts.map(([part, ...tests]) => ({ part, tests: tests.flat() })),
});

interface Gap {
	readonly item: string;
	readonly gap: string;
	readonly files?: readonly string[];
}

const waiting = (
	id: string,
	rest: string,
	gap: Gap,
	...tests: readonly (readonly Proof[])[]
): Clause => ({
	id,
	rest,
	state: "waiting",
	...gap,
	tests: tests.flat(),
});

const postponed = (id: string, rest: string, place: string): Clause => ({
	id,
	rest,
	state: "postponed",
	place,
});
const outside = (id: string, rest: string, place: string): Clause => ({
	id,
	rest,
	state: "outside",
	place,
});

const toolHost = "M2.20 Tool host (postponed for pilot)";

const noVoids =
	"a revoked device or a changed policy doesn't end the waiting message yet, no device is told that one has ended, and no command cancels one";
const noDayRecovery =
	"the 24-hour recovery of a hub without an approver, with its alerts, isn't there yet";
const macControls =
	"the escape suite has no test yet of an inspector opened by another process, nor of the startup files on macOS";
const mailCrashes = hub(
	"model/send-attempt-crash.heavy",
	"a mail goes out at most once when its hub is killed at 'issued'",
	"a mail goes out at most once when its hub is killed at 'redeemed'",
	"a mail goes out at most once when its hub is killed at 'sending'",
	"a mail goes out at most once when its hub is killed at 'requested'",
	"a mail goes out at most once when its hub is killed at 'answered'",
	"a mail goes out at most once when its hub is killed at 'storing'",
	"a mail goes out at most once when its hub is killed at 'stored'",
);
const scheduledCrashes = hub(
	"model/send-attempt-crash.heavy",
	"a scheduled mail goes out at most once when its hub is killed at 'issued'",
	"a scheduled mail goes out at most once when its hub is killed at 'requested'",
	"a scheduled mail goes out at most once when its hub is killed at 'stored'",
);
const refusedByPolicy = hub(
	"outbox/native-tick",
	"needs a new approval once it is refused by a policy among the modules of the free set",
	"needs a new approval once it is refused by a policy among the modules of the fake-commercial set",
);
const endedByCause = hub(
	"outbox/void-triggers",
	"ends with every cause and in the same write, or not at all",
	"and each cause have exactly one winner",
	"never gets an ended item, nor its approval, even once the clock is set back",
);

// Every clause of the tables in docs/roadmap/m2.md, by its first cell, with a hash of the others. A
// clause is proven only when each of its parts has a test that fails without it; a clause that the
// tests show in part waits.
export const clauses: readonly Clause[] = [
	// Deliverables
	waiting(
		"MK intake, private key lifetime, LOCKED/unlock, control socket and stdin/EOF drain",
		"e4e17e858942",
		{
			item: "M2.11",
			gap: "a hub that holds only its wrapped key can't be unlocked yet, and there is no control socket",
		},
		hub(
			"kernel/sidecar-input.heavy",
			"is ready on the final initial byte, delivers resumes and stops at shutdown",
			"stops cleanly on EOF at a frame boundary after the initial frame",
		),
		hub(
			"kernel/sidecar-input-public.heavy",
			"adds no stdin consumer when the built public module is imported",
		),
		hub(
			"lifecycle/sidecar-stop.heavy",
			"forces exit 1 after the real ten-second grace when asynchronous close never settles",
		),
		hub(
			"lifecycle/sidecar-resume-public.heavy",
			"forwards a native frame through the compiled public loop and adapter",
		),
	),
	proven(
		"Encrypted store, native key verification and atomic per-module migrator",
		"ced757cb7464",
		[
			"Encrypted store",
			hub("store/store", "persists encrypted pages, verifies the key and refuses overwrite"),
			hub(
				"store/compiled-native-storage.heavy",
				"opens the built native storage export with delivered SQL, audit first and bare reopen",
			),
		],
		[
			"native key verification",
			hub(
				"store/store",
				"persists encrypted pages, verifies the key and refuses overwrite",
				"does not turn plaintext, missing or empty databases into a new hub",
			),
		],
		[
			"atomic per-module migrator",
			hub(
				"store/store",
				"runs migration files atomically, including complete trigger bodies",
				"rejects a newer schema and migration transaction escapes",
			),
			hub(
				"lifecycle/session-rawcontent.heavy",
				"registers rawcontent on the original Session without applying it until explicitly requested",
			),
		],
	),
	proven(
		"Full-sync requests and verified settings for native encrypted connection opening",
		"c0a41c755a68",
		[
			"Full-sync requests",
			hub(
				"store/durability",
				"native defaults stay off while every created or reopened encrypted connection enables both flags",
			),
			hub(
				"store/open-security",
				"sets both native full-sync flags before opening-time database configuration",
			),
		],
		[
			"verified settings for native encrypted connection opening",
			hub(
				"store/open-security",
				"refuses a real native fullfsync mismatch and closes the unverified connection",
				"refuses a real native checkpoint_fullfsync mismatch and closes the unverified connection",
			),
		],
	),
	proven(
		"Append-only authenticated audit chain, bounded verified JSONL",
		"36e00fc56bf9",
		[
			"Append-only",
			hub("store/audit", "appends within the caller's transaction and aborts update/delete"),
		],
		[
			"authenticated audit chain",
			hub(
				"store/audit",
				"detects row tampering and truncation against the committed head",
				"rejects the wrong HMAC key and arbitrary content metadata",
			),
			hub(
				"audit/checked-rows-model",
				"answers as one that reads every row (history 1)",
				"answers as one that reads every row (history 2)",
				"answers as one that reads every row (history 3)",
			),
		],
		[
			"bounded",
			hub(
				"store/audit-export",
				"uses bounded keyset batches and selects only audit metadata, including beyond the requested page",
				"bounds a maximum-width page to 1000 events and 2 MiB while retaining an actual continuation",
			),
		],
		[
			"verified JSONL",
			hub(
				"store/audit-export",
				"exports immutable deterministic allowlisted JSONL only after real HMAC verification",
				"refuses late tampering outside the selected output page and shares verification with verify",
			),
		],
	),
	proven(
		"Durable jobs, leases, crash recovery, ID-only events",
		"61a993d30af4",
		[
			"Durable jobs",
			hub(
				"jobs/core",
				"joins consumer state, enqueue, event and actual audit in one native commit",
			),
			hub(
				"jobs/compiled.heavy",
				"runs compiled native jobs/events using only staged SQL with distinct migration directories",
			),
		],
		[
			"leases",
			hub(
				"jobs/core",
				"serializes one account while a second account makes progress",
				"recovers wall-expired leases and fences the old capability after handoff",
			),
			hub(
				"jobs/processes.heavy",
				"serializes concurrent same-account claims across two native processes",
			),
		],
		[
			"crash recovery",
			hub(
				"jobs/processes.heavy",
				"recovers a killed durable claimant only at persisted expiry after a backward restart clock",
			),
			hub(
				"jobs/runner.heavy",
				"finishes the job of a killed process once, when its lease has ended",
			),
		],
		[
			"ID-only events",
			hub(
				"events/core",
				"copies native ID metadata, isolates owner pages and persists sequences across reopen",
			),
			hub("events/adversarial", "refuses extra field without a persisted event"),
		],
	),
	proven(
		"Statement verifier, challenge consumption and PIN outside transactions",
		"a3d1600cc12e",
		[
			"Statement verifier",
			hub(
				"identity/challenges",
				"checks ES256 before spending the PIN and burns a wrong-domain signature",
				"binds issued bytes, audience, epoch, device, nonce and the entire send window",
			),
			hub(
				"identity/fake-device",
				"refuses a different approval key on the owner's native transport before PIN work",
			),
			hub(
				"model/send-approval-integrity",
				"send approval integrity email fault=signature-bit repair=correct-first",
			),
			hub(
				"identity/native-account-approvals.heavy",
				"refuses another original session's genuine owner peer before PIN or account effects",
			),
			hub(
				"identity/compiled-admin.heavy",
				"loads compiled native admin exports and reopens both delivered migrations",
			),
			hub(
				"authz/admin-ops-public.heavy",
				"builds the admin-op service and runs a CLI op through the package root",
			),
			hub(
				"outbox/compiled-approval.heavy",
				"loads the compiled approval services and reopens all three delivered native migrations",
			),
		],
		[
			"challenge consumption",
			hub(
				"identity/challenges",
				"accepts a native TLS owner's exact signed send once with the real PIN",
				"allows only one simultaneous accept and one Argon2 attempt",
			),
			hub(
				"lifecycle/native-account-approvals-compiled.heavy",
				"owns the compiled account approval graph through the original session (cached)",
			),
		],
		[
			"PIN outside transactions",
			hub(
				"identity/challenges",
				"requires a new challenge after a real wrong PIN and counts exactly one attempt",
				"keeps Argon2 outside the store transaction and rechecks revocation after awaiting policy",
			),
			hub(
				"identity/pin",
				"checks a real Argon2 PIN outside a transaction and issues one scoped use",
			),
			hub(
				"identity/pin-admission.heavy",
				"enforces prepared and verified admission caps before and after genuine native hashing",
			),
			hub(
				"lifecycle/native-account-approvals-lifetime.heavy",
				"fences account approvals immediately and drains real PIN acceptance before releasing the session",
			),
		],
	),
	proven(
		"Immutable revision freeze, snapshot/flags, acknowledgements, draft lock and owner-counted N-of-M",
		"68665a4e9882",
		[
			"Immutable revision freeze",
			hub(
				"drafts/freeze",
				"allows at most one live outbox lock and refuses stale rev or altered source binding",
				"invalidates old data proofs on release and edit, then freezes the actual next revision",
			),
			hub(
				"drafts/revision-immutability",
				"aborts the enclosing write so changes made before a refused update do not commit",
			),
			hub(
				"drafts/compiled-revisions.heavy",
				"runs compiled revisions and one-use freeze using only actual staged exports and SQL",
			),
			hub(
				"drafts/compiled-revision-immutability.heavy",
				"ships and applies revision immutability through the compiled hub and its actual SQL assets",
			),
		],
		[
			"snapshot",
			hub(
				"drafts/freeze",
				"refuses snapshot body changes beyond actual immutable revision",
				"refuses snapshot recipients changes beyond actual immutable revision",
				"refuses snapshot subject changes beyond actual immutable revision",
				"refuses snapshot attachments changes beyond actual immutable revision",
			),
		],
		[
			"flags",
			hub(
				"drafts/freeze",
				"authenticates stored frozen flags and refuses old active-lock resurrection after consumption",
			),
			hub("outbox/propose", "requires independently recomputed native flags DATA"),
			hub(
				"drafts/compiled-draft-corrections.heavy",
				"runs corrected draft flags, clock transitions and applicability through the built root",
			),
		],
		[
			"acknowledgements",
			hub(
				"outbox/verifier",
				"requires acknowledgements before issuing authority and preserves their exact hash",
			),
		],
		[
			"draft lock",
			hub(
				"outbox/propose",
				"takes the real draft lock at propose and persists exact immutable data with ID-only audit/events",
			),
		],
		[
			"owner-counted N-of-M",
			hub(
				"outbox/propose-approvals",
				"counts users once and always requires the owner and every frozen required user",
			),
			hub(
				"outbox/verifier",
				"stores the owner vote without passing a two-user threshold or counting it twice",
			),
		],
	),
	proven(
		"One injected clock with separate wall and monotonic sources, and bounded timers",
		"2b68c368e17e",
		[
			"One injected clock with separate wall and monotonic sources",
			hub(
				"kernel/clock",
				"reads the native wall clock each time",
				"reads the separate native monotonic clock without rounding",
			),
		],
		[
			"bounded timers",
			hub(
				"kernel/clock.heavy",
				"keeps the 2**31 - 1 timer pending without an overflow warning",
				"refuses invalid waits synchronously while accepting both bounded edges",
				"times out real work at its deadline and returns work that finishes first",
			),
		],
	),
	proven(
		"Scheduler use of the clock, `nextTick` and the GritQL timer ban",
		"c5417df00c62",
		[
			"Scheduler use of the clock",
			hub(
				"outbox/scheduler.heavy",
				"drives planTick over rows 2^31 ms and 30 days ahead with no overflow and no wait over 15 s",
			),
		],
		[
			"`nextTick`",
			hub(
				"kernel/clock",
				"waits whole ms up to a full tick, at once when due, and a full tick without a usable time",
			),
		],
		[
			"the GritQL timer ban",
			hub(
				"outbox/timer-rule",
				"reports all26 kept raw forms as real errors through the production root scope",
			),
			hub(
				"outbox/suppression-scan",
				"root lint runs the scan, which passes the actual outbox and fails a copy with a planted token",
			),
		],
	),
	proven(
		"Static outbox timer diagnostics, suppression refusal and external policy cache inputs",
		"485afe779536",
		[
			"Static outbox timer diagnostics",
			hub(
				"outbox/timer-rule",
				"reports all26 kept raw forms as real errors through the production root scope",
			),
		],
		[
			"suppression refusal",
			hub(
				"outbox/timer-rule",
				"witnesses every kept native suppression form and flags all seven when unsuppressed",
			),
			hub(
				"outbox/suppression-scan",
				"root lint runs the scan, which passes the actual outbox and fails a copy with a planted token",
				"refuses the literal token anywhere in source bytes: /* beforebiome-ignoreafter */",
				"refuses a nested Biome configuration or ignore file: biome.json",
				"enforces the file byte boundary before reading an oversized source",
				"covers every root .gitignore pattern that can match below the outbox",
			),
		],
		[
			"external policy cache inputs",
			hub(
				"outbox/timer-rule",
				"has every external policy file among the inputs of the hub's cached tests",
			),
		],
	),
	proven(
		"Tick, pre-flight, bounded pre-claim reads, hold-if-reply, missed sweep and limits",
		"182a6b63c8c3",
		[
			"Tick",
			hub("outbox/tick", "is sent once, after the check of its account and its own read"),
			hub(
				"outbox/native-tick",
				"ends what was missed, sends what is due and keeps what comes later",
			),
			hub(
				"lifecycle/scheduler-public.heavy",
				"gates and awaits the actual scheduler through the compiled public factories",
			),
		],
		[
			"pre-flight",
			hub(
				"outbox/tick",
				"runs once 15 minutes ahead for all items that come up, and not again when they are due",
				"keeps scheduled items back until one passes, but not an immediate one",
			),
		],
		[
			"bounded pre-claim reads",
			hub(
				"outbox/tick",
				"hold every item of the account after one read",
				"delays one item only when a provider read hangs",
			),
			hub(
				"outbox/scheduler.heavy",
				"makes at most one pre-claim read per tick over 10,000 simulated items",
			),
		],
		[
			"hold-if-reply",
			hub(
				"outbox/tick",
				"needs approval again after a new reply, unless its owner chose to send anyway",
			),
			hub("outbox/native-tick", "needs a new approval after a reply that only its claim finds"),
		],
		[
			"missed sweep",
			hub("outbox/tick", "asks for approval again after a sleep past it, and nothing is sent"),
			hub(
				"outbox/native-tick",
				"ends what was missed, sends what is due and keeps what comes later",
			),
		],
		[
			"limits",
			hub(
				"outbox/propose-schedule-limits",
				"are all that it takes, whatever has ended and whatever others have",
				"give two waiting sends one last place, before the PIN and with it, once the other ends",
				"is a whole minute, from one minute to thirty days after its proposal",
				"is more than its undo time and at most thirty days after its approval",
				"opens a window that ends after the chosen lateness",
			),
		],
	),
	proven(
		"Two-clock rule, DST refusal, Temporal check and no early/late send",
		"3e663091bec8",
		[
			"Two-clock rule",
			hub(
				"outbox/claim",
				"waits if the provider's time is not this account's, too old or far from the hub's",
			),
			hub(
				"outbox/tick",
				"never ask for a claim outside the window, and do ask when both are inside it",
			),
		],
		[
			"DST refusal",
			hub(
				"outbox/scheduler",
				"refuses new-york-gap-0230 with its own code",
				"refuses london-overlap-0130 with its own code",
				"refuses lord-howe-gap-0215 with its own code",
			),
		],
		[
			"Temporal check",
			hub(
				"outbox/scheduler",
				"fails new schedules with SCHEDULING_UNAVAILABLE while Temporal is missing",
			),
			hub("lifecycle/preflight", "only warns when Temporal is missing"),
		],
		[
			"no early/late send",
			hub(
				"outbox/tick",
				"never ask for a claim outside the window, and do ask when both are inside it",
				"send late but inside the window when the hub clock was set back for a while",
			),
			hub(
				"outbox/verifier",
				"rechecks a late scheduled approval after the PIN and never turns it into an immediate send",
			),
		],
	),
	proven(
		"Guarded claim, current approvers/epoch/SendPolicy, serial pacing and executor",
		"27c2d4985f12",
		[
			"Guarded claim",
			hub("outbox/claim", "moves it to SENDING and stores its only ticket in the same write"),
			hub("outbox/claim-state", "spends its approvals and its draft lock and moves it on, once"),
			hub(
				"outbox/claim-state-model.heavy",
				"claims every item at most once, whatever happens in between",
			),
		],
		[
			"current approvers",
			hub(
				"outbox/claim-state",
				"refuses while the approving device may not approve",
				"refuses an item that asks for less than today's rule for approvals",
			),
		],
		[
			"epoch",
			hub(
				"outbox/claim-state",
				"refuses after the epoch moved on",
				"refuses an approval that signed something else",
			),
		],
		[
			"SendPolicy",
			hub(
				"outbox/claim",
				"asks the send policy last, about exactly this message, with no transaction open (free)",
				"asks the send policy last, about exactly this message, with no transaction open (fake-commercial)",
				"stores nothing if the policy denies",
				"does not trust the policy service's own decision beyond its two words",
			),
		],
		[
			"serial pacing",
			hub("outbox/executor", "keeps the pace of one account while other accounts go on"),
		],
		[
			"executor",
			hub(
				"outbox/executor",
				"claims the item, sends it once and ends the attempt together with the item",
			),
			hub(
				"outbox/executor-outbox",
				"claims an approved item, sends it once and ends it in the write that ended its attempt (email)",
				"claims an approved item, sends it once and ends it in the write that ended its attempt (chat)",
			),
			hub(
				"outbox/executor.heavy",
				"sends a mail once and has its receipt when the item moves",
				"ends FAILED when no connection comes about",
			),
		],
	),
	waiting(
		"Renderer-specific classifiers, no-effect-only retries, UNKNOWN reconciliation",
		"3f50523af338",
		{
			item: "M2.9",
			gap: "a send that provably had no effect isn't tried again yet, and the hub never asks the provider about an unknown one, although the outbox can store what such a look finds",
		},
		hub(
			"outbox/classifiers/slack",
			"recognizes the definite channel_not_found refusal independently of HTTP status",
			"keeps unrecognized 4xx responses and success shaped bodies ambiguous",
		),
		hub(
			"outbox/http-send",
			"lets only an answer of Gmail that refuses the request end an attempt: 403 as FAILED ends FAILED",
			"lets only an answer of Gmail that refuses the request end an attempt: 500 as FAILED ends UNKNOWN",
		),
		hub(
			"outbox/executor-outbox",
			"ends an item UNKNOWN whose connection was cut, and never sends it again (email)",
			"ends an item UNKNOWN whose connection was cut, and never sends it again (chat)",
		),
		hub(
			"outbox/settle.heavy",
			"a hub killed while it stores that a later look found the message knows as little as before",
			"a hub killed while it stores that a later look found nothing knows as little as before",
		),
	),
	waiting(
		"Every retained void trigger, cancel races and desktop-device/CLI tightening; browser/mobile/own-agent/host clauses postponed",
		"08063f121673",
		{ item: "M2.10", gap: noVoids },
		hub(
			"outbox/void",
			"ends it, its approvals and its lock for every reason, or nothing when a step fails",
			"finds exactly the open items of an account, a plugin instance or an approving device",
			"lets only the first one through, also inside one write",
		),
		endedByCause,
	),
	proven(
		"CLI package, one file per command/check and inert self-contained payload",
		"db3831feb417",
		[
			"CLI package",
			cli(
				"build-provenance.heavy",
				"binds real compiled CLI sources, dependency membership, chunks and lock to its payload catalogue",
			),
		],
		[
			"one file per command/check",
			cli(
				"payload-build.heavy",
				"discovers added command/check files in source and actual compiled closure without registration",
			),
		],
		[
			"inert self-contained payload",
			cli(
				"payload-adversarial.heavy",
				"imports the staged ESM entries without output, process hooks or active native resources",
			),
			cli(
				"runtime-parent-loader.heavy",
				"rejects a legacy runtime loader reachable from a CommonJS entry",
			),
			cli(
				"runtime-loaders.heavy",
				"rejects direct node:module import before creating a staged payload",
			),
		],
	),
	proven(
		"Shared bounded reader and portable path/tree/record validation",
		"425bd54329af",
		[
			"Shared bounded reader",
			boundedFiles(
				"reader",
				"keeps exact maximum and expected-size neighbors distinct",
				"refuses nonregular, missing and multiply-linked files",
				"refuses directory junctions or symlinks instead of canonicalizing through them",
			),
		],
		[
			"portable path",
			boundedFiles(
				"portable",
				'refuses nonportable path input without coercion: "a/../b"',
				'refuses nonportable path input without coercion: "CON"',
				"keeps independent total, component and depth bound neighbors",
			),
		],
		[
			"tree",
			boundedFiles(
				"portable",
				"refuses duplicate, case or ancestor collision [ 'A', 'a' ]",
				"keeps consistent siblings, caller order and empty-tree policy unchanged",
			),
		],
		[
			"record validation",
			boundedFiles(
				"portable",
				"projects only the selected bytes byte field into a frozen copy",
				"refuses invalid selected file size -1",
			),
		],
	),
	waiting(
		"Recovery, epoch, bootstrap-once, restore semantics, maintenance and MK/database rotation",
		"0fa1929e6a11",
		{
			item: "M2.12",
			gap: `the master key can't be rotated yet, and ${noDayRecovery}`,
		},
		hub(
			"recovery/native-restore-install.heavy",
			"opens from the recovery code alone, with the hub's identity and no device's rights",
			"is the restored hub when the restore is killed right after the rename",
		),
		hub(
			"authz/restore-bootstrap.heavy",
			"bootstraps an existing restored owner once through its installed PIN without inserting another PIN",
		),
	),
	proven(
		"FakeDevice over real signed Node TLS requests",
		"644d4da1690b",
		[
			"FakeDevice",
			hub(
				"identity/fake-device",
				"refuses a genuine challenge shown under a different native operation",
			),
		],
		[
			"over real signed Node TLS requests",
			hub(
				"identity/fake-device",
				"uses the owner's real reconnected TLS identity for an exact signed effect and refuses replay",
				"refuses a different approval key on the owner's native transport before PIN work",
			),
		],
	),
	waiting(
		"Hub-identity rotation and old identity/TLS retirement",
		"b38625a3e0aa",
		{
			item: "M2.24",
			gap: "a running hub can't rotate its identity yet, and no test covers the retirement of the old certificate",
		},
		hub(
			"identity/hub-key-rotation",
			"rotates to a successor signed by the outgoing identity key and keeps the statement key",
			"locks the outgoing identity and serves the successor's TLS key after reload",
		),
		hub(
			"identity/hub-key-rotation.heavy",
			"keeps the rotated identity when a process dies right after the rotation commits",
			"lets exactly one of two processes rotate the same identity",
			"never writes the outgoing or successor private key to the database files",
		),
	),
	proven(
		"ExtensionRegistry/config loader, sha512 pins, isolated module databases, restrict-only failure",
		"e2b56eee8fde",
		[
			"ExtensionRegistry",
			hub(
				"extensions/registry",
				"loads modules in config order and keeps only their declared registrations",
				"refuses an undeclared service even when the module catches the refusal",
			),
		],
		[
			"config loader",
			hub(
				"extensions/registry",
				"loads modules in config order and keeps only their declared registrations",
				"fails when module evaluation throws, has a syntax error or never finishes",
			),
		],
		[
			"sha512 pins",
			hub(
				"extensions/artifacts",
				"checks every pin before any configured module runs",
				"refuses an entry whose bytes changed after it was pinned",
				"refuses a migration whose bytes do not match its pin",
			),
		],
		[
			"isolated module databases",
			hub(
				"extensions/database",
				"gives each module its own encrypted file, keyed for that module only",
				"keeps a module inside its own tables",
			),
		],
		[
			"restrict-only failure",
			hub(
				"extensions/policy",
				"AND-s every policy: require takes the most approvals, deny wins",
				"denies an allow result",
				"denies a rejection",
				"denies a policy still running after two seconds",
			),
		],
	),
	waiting(
		"Eight free extension implementations and hostile fake-commercial variants",
		"dedf254789fa",
		{
			item: "M2.14",
			gap: "approval, claim and scheduler are tested with both sets, but no whole hub, crash test or random history runs with the commercial one, and no test covers a free extension for transport, certificates, push or backup",
		},
		hub(
			"extensions/free",
			"never decides or grants more than the free floor at propose, claim and retry",
			"keeps the local chain the record and delivers only to module sinks",
		),
		hub(
			"outbox/policy-modules",
			"let an approved item go if it has none",
			"let an approved item go beside every hostile one that has no part in approvals",
		),
		hub(
			"extensions/free-identity.heavy",
			"projects only the registered owner even when another user row exists",
		),
		hub(
			"extensions/free-workspace.heavy",
			"rechecks durable membership after native replacement and tombstoning",
		),
	),
	proven(
		"Installer exact integrity/per-file hashes, no scripts, no extra/missing/tampered/linked files",
		"007f1c485c3d",
		[
			"Installer exact integrity",
			hub(
				"plugins/installer",
				"checks exact compressed integrity before unpack or filesystem writes",
				"admits exactly the five pinned first-party packages without executing them",
				"snapshots native release pins and archive bytes instead of trusting later mutation",
			),
			hub(
				"plugins/installer-inspect",
				"uses only its captured native catalog and original archive, never a caller's record",
			),
			hub(
				"plugins/installer-writer.heavy",
				"holds a native writer across completed installs until its child closes the factory",
			),
		],
		[
			"per-file hashes",
			hub("plugins/installer-inspect", "refuses a rewritten file and leaves that tree untouched"),
			hub(
				"installer/native-app-files-resource.heavy",
				"resource content refuses same-size member tampering after verification",
			),
			hub(
				"installer/native-sqlite-content.heavy",
				"checks the descriptor's signed hash against the real file bytes",
			),
		],
		[
			"no scripts",
			hub("plugins/installer", "refuses install script without running package scripts"),
		],
		[
			"no extra",
			hub("plugins/installer-inspect", "refuses a extra file and leaves that tree untouched"),
		],
		[
			"missing",
			hub("plugins/installer-inspect", "refuses a missing file and leaves that tree untouched"),
		],
		[
			"tampered",
			hub("plugins/installer-inspect", "refuses a rewritten file and leaves that tree untouched"),
		],
		[
			"linked files",
			hub(
				"plugins/installer-inspect",
				"refuses a hard-linked file and leaves that tree untouched",
				"refuses an existing target replaced by a directory link",
			),
		],
	),
	proven(
		"Supervisor exact argv/minimum Node, rehash before spawn, RSS/timeout kills, idle exit and leases",
		"1ba66d6b2b7d",
		[
			"Supervisor exact argv",
			hub(
				"plugins/supervisor",
				"spawns the exact production argv, with the data grant only when declared",
			),
		],
		[
			"minimum Node",
			hub("plugins/supervisor", "checks the Node floor and refuses shim executables"),
		],
		[
			"rehash before spawn",
			hub(
				"plugins/supervisor",
				"refuses the next spawn after a same-size rewrite",
				"verifies again at every spawn, not only at activation",
			),
			hub(
				"plugins/supervisor/configuration.heavy",
				"answers each instance from its own, again after a crash and an idle stop",
			),
		],
		[
			"RSS",
			hub(
				"plugins/supervisor",
				"kills strictly above 512 MiB and when a reading stays unobservable",
			),
			hub("plugins/supervisor.heavy", "kills a growing plugin above 512 MiB within two ticks"),
		],
		[
			"timeout kills",
			hub("plugins/supervisor", "times out, cancels and kills after the grace"),
			hub("plugins/supervisor.heavy", "times out a silent call and kills after the grace"),
		],
		[
			"idle exit",
			hub(
				"plugins/supervisor",
				"stops after exactly ten idle minutes; liveness and host requests do not count",
			),
		],
		[
			"leases",
			hub(
				"plugins/supervisor",
				"keep the process past idle and resume idle accounting at expiry",
				"end with the process, at revoke and at close",
			),
		],
	),
	proven(
		"Selected tagged stdio/FIFO host channel, limits, no handles, exit drain/cleanup",
		"384faa319118",
		[
			"Selected tagged stdio/FIFO host channel",
			hub(
				"plugins/supervisor.heavy",
				"serve the channel contract and attribute host fetches to the call in flight",
			),
			hub(
				"plugins/supervisor-frames",
				"accepts only the four strict JSON-RPC envelopes and the host request channel",
			),
			hub(
				"plugins/supervisor-platform.heavy",
				"gives the plugin only unlinked FIFOs and leaves nothing in the stdio root",
			),
		],
		[
			"limits",
			hub(
				"plugins/supervisor-frames",
				"refuses one byte more on the mcp channel before the LF arrives",
				"refuses one byte more on the host channel before the LF arrives",
				"never buffers more than the limit plus one byte",
			),
			hub(
				"plugins/supervisor-platform.heavy",
				"processes a flood of small notifications with bounded hub memory",
			),
		],
		[
			"no handles",
			hub(
				"plugins/supervisor",
				"gives the plugin exactly three stdio descriptors and no IPC channel",
			),
			hub(
				"plugins/supervisor-platform.heavy",
				"a _forkChild(1) handle send aborts the plugin before sending",
				"refuses handle sends on both reinstated FIFO descriptors with ENOTSOCK",
			),
		],
		[
			"exit drain",
			hub("plugins/supervisor", "still resolves a reply written just before the plugin exits"),
			hub(
				"plugins/supervisor-lifecycle",
				"decodes a reply that only the exit drain hands over before failing the call",
			),
			hub(
				"plugins/supervisor-platform.heavy",
				"bounds the exit drain when another writer holds the stdout FIFO",
			),
		],
		[
			"cleanup",
			hub(
				"plugins/supervisor-lifecycle",
				"destroys stdio after a synchronous spawn throw and counts a spawn crash",
				"reports success only after streams that outlived their bound have closed",
			),
			hub(
				"plugins/supervisor-platform.heavy",
				"gives the plugin only unlinked FIFOs and leaves nothing in the stdio root",
			),
		],
	),
	proven(
		"Broker canonicalization/header allowlists, batch/hub/inspector denial, DNS pinning",
		"42461a4889c0",
		[
			"Broker canonicalization",
			hub("plugins/broker/channel/decision", "denies invalid methods and non-canonical URLs"),
		],
		[
			"header allowlists",
			hub(
				"plugins/broker/channel/headers",
				"forwards only the content headers for gmail-v1, lower-cased and in order",
				"forwards only the content headers for gmail-readonly-v1, lower-cased and in order",
				"forwards only the content headers for slack-v1, lower-cased and in order",
				"refuses a repeated forwarded header in any case and ignores repeated dropped ones",
			),
			hub(
				"plugins/broker/channel/decision",
				"allows a read with only the allowlisted plugin headers",
				"refuses method override headers and invalid header lists",
			),
		],
		[
			"batch",
			hub(
				"plugins/broker/channel/profiles",
				"denies POST https://gmail.googleapis.com/batch as batch",
			),
		],
		[
			"hub/inspector denial",
			hub(
				"plugins/broker/addresses",
				"keeps fixed and current-bind ports denied without caller additions",
			),
		],
		[
			"DNS pinning",
			hub(
				"plugins/broker/pinned-https",
				"pins one DNS resolution and checks the original TLS name and Host before sending",
			),
		],
	),
	proven(
		"Common encrypted credential references, per-credential refresh, durable rotation, no send refresh",
		"10c2eb6378a0",
		[
			"Common encrypted credential references",
			hub(
				"credentials/sealing",
				"stores every kind as a versioned AES-256-GCM value under the secrets subkey",
				"binds each value to its reference, owner, kind and generation",
			),
			hub(
				"credentials/compiled-vault.heavy",
				"runs the compiled vault's sealing, refresh, restore and revoke using only actual staged exports and SQL",
			),
			hub(
				"identity/native-slack-connect-probe.heavy",
				"uses the fixed POST and captured token, then transfers one-use response DATA",
			),
		],
		[
			"per-credential refresh",
			hub(
				"credentials/vault",
				"shares one refresh across vaults/adapters and lets other credentials progress",
			),
		],
		[
			"durable rotation",
			hub(
				"credentials/refresh-failure",
				"keeps the previous value sealed for the next generation and unusable during the exchange",
				"keeps interrupted refreshes unavailable across reopens until authorized replacement",
			),
		],
		[
			"no send refresh",
			hub(
				"credentials/refresh",
				"never refreshes a send or a read without an adapter, and expires them on the clock",
			),
		],
	),
	waiting(
		"Every attempted outbound connection, refused/failed attempts, one result and positive control",
		"9f5befc6c5e2",
		{
			item: "M2.17b",
			gap: "the recorder sees only the network code that the hub shares: no test puts it around a whole hub or around a plugin process",
		},
		recorder(
			"observer",
			"records refusal before fake dispatch and distinguishes DNS and connection failures",
			"records an actual local connection failure that never reaches a fake",
			"requires consumer-selected caller coverage rather than the report's own roster",
			"retains a real loopback positive control for hub",
		),
		hub(
			"plugins/broker/network-observer",
			"records a denied destination before DNS or socket dispatch",
			"records an actual resolver-hook failure without dialing",
			"records a real loopback connection refusal as connect failure",
		),
	),
	proven(
		"Retained renderer/digest pinning, exact approved request and one-shot broker ticket; JSON-template renderer/classifier/corpus postponed",
		"7c14797a4a78",
		[
			"Retained renderer",
			hub(
				"outbox/renderers/gmail-rfc5322",
				"matches the independently pinned ASCII MIME and entire outer-wire hash",
			),
			hub(
				"outbox/renderers/catalog",
				"uses exact delivered UTF-8 wire bytes, one footer LF and no MIME stamp fields",
			),
		],
		[
			"digest pinning",
			hub(
				"outbox/renderers/gmail-rfc5322",
				"matches the independently pinned ASCII MIME and entire outer-wire hash",
			),
			hub("outbox/claim", "is refused if a second build differs from the first"),
		],
		[
			"exact approved request",
			hub(
				"outbox/renderers/native",
				"recomputes a mutated owned output rather than accepting its earlier projection",
				"refuses a changed approved bodySha256 field",
				"refuses changed actual body bytes against the approved projection",
			),
			hub("outbox/tickets", "durably burns a found ticket after body mismatch before refusing"),
			hub(
				"plugins/broker/host-fetch",
				"refuses a ticket for other bytes, and burns it for the right ones",
			),
		],
		[
			"one-shot broker ticket",
			hub(
				"outbox/tickets",
				"allows exactly one redemption and one dispatch across concurrent facades of the same real store",
			),
		],
	),
	proven(
		"Neutral request profile registry, field/value allowlists, separately owned verifier seam",
		"dfc9737cb3dd",
		[
			"Neutral request profile registry",
			hub(
				"plugins/broker/ai/verification",
				"requires each merged profile exactly once and rejects malformed registrations",
				"refuses endpoint, method and profile substitution for messages-api-v1",
			),
		],
		[
			"field",
			hub(
				"plugins/broker/ai/verification",
				"refuses unknown executable and disclosure fields in messages-api-v1",
				"refuses unknown executable and disclosure fields in responses-api-v1",
				"refuses unknown executable and disclosure fields in chat-completions-v1",
			),
		],
		[
			"value allowlists",
			hub(
				"plugins/broker/ai/verification",
				"binds exact model, instructions and prompt for messages-api-v1",
				"binds exact model, instructions and prompt for responses-api-v1",
				"binds exact model, instructions and prompt for chat-completions-v1",
				"pins Responses stateless streaming and optional effort without widening settings",
				"pins Messages stream omission, token budget, beta and model-supported fallback",
			),
		],
		[
			"separately owned verifier seam",
			hub(
				"plugins/broker/ai/verification",
				"supports a native registration without adding an inferred production profile",
			),
			hub(
				"plugins/broker/ai/unbundled-profile",
				"may stay unregistered while every bundled registration stays required",
				"refuses each request under it before routing",
				"sends no provider key under it until the broker names its credential header",
			),
		],
	),
	postponed(
		"Postponed for pilot: tool host canonical discovery, per-job recheck, lookup-bound GET/HEAD, secret substitution and caps",
		"ef224439bcad",
		toolHost,
	),
	waiting(
		"Durable plugin lifecycle, reviewed generations, disable/quarantine and uninstall after purge",
		"5ce8d15754be",
		{ item: "M2.25", gap: "no test uninstalls a plugin after its data is purged" },
		hub(
			"plugins/activation/service",
			"needs the review, a fresh file check and the owner's approval, in that order",
		),
		hub(
			"plugins/registry/records",
			"records only real pinned installer output, with inert state and exact digests, across reopen",
		),
		hub(
			"plugins/registry/compiled.heavy",
			"loads the compiled registry root export and delivered migration in a genuine reopened store",
		),
		hub(
			"installer/native-app-admission.heavy",
			"switches a signed release's plugin on, over to its candidate and off",
		),
		hub(
			"lifecycle/native-session-context.heavy",
			"requires actual bootstrap and captures the original native catalog without request overrides",
		),
		hub(
			"lifecycle/native-session-lifetime.heavy",
			"locks authority immediately but retains the store and writer lock until real verification drains",
		),
	),
	waiting(
		"Fixed-code refusals and absent postponed routes/discovery/key sources",
		"913e39760003",
		{
			item: "M2.11",
			gap: "no test lists the hub's routes and its discovery document and finds the postponed ones absent",
		},
		hub(
			"lifecycle/preflight",
			"refuses the postponed key source DRAFTYAK_MASTER_KEY by its presence alone",
			"refuses the postponed key source CREDENTIALS_DIRECTORY by its presence alone",
		),
		hub(
			"outbox/propose",
			"refuses SMS, agent proposals and fractional schedule minutes without mutation",
		),
	),
	waiting(
		"Linux native-store refusal, no silent new identity, admitted Windows/macOS unlock and measured Keychain prompts",
		"b39f1a3a4293",
		{
			item: "M2.11",
			gap: "no test starts a hub with a real key store, so none shows the refusal without one or the Keychain's prompts",
		},
		hub(
			"lifecycle/session",
			"creates the hub on a first run and reopens it with the same key",
			"refuses an empty database file with M2.1's instruction and keeps it",
		),
	),
	waiting(
		"Native Back up now interface, encrypted desktop recovery and restore hooks",
		"b644ca5cdbc3",
		{
			item: "M2.12",
			gap: "the hub has no service yet that makes a backup for the desktop app; its parts are tested one by one",
		},
		hub(
			"identity/native-backup-challenges.heavy",
			"refuses the wrong genuine PIN without applying backup state or publishing a lease",
		),
		hub(
			"identity/native-backup-imports.heavy",
			"loads the send verifier first in a fresh Vite module graph",
		),
		hub(
			"identity/native-backup-operations.heavy",
			"issues only post-commit one-use opaque execution and spends foreign-session or foreign-peer attempts",
		),
		hub(
			"identity/native-backup-original-methods.heavy",
			"uses original owner-module methods for one genuine account approval and session cleanup",
		),
		hub(
			"recovery/backup-image-binding.heavy",
			"refuses wrong singleton values and types without filtering extra rows",
		),
		hub(
			"recovery/backup-image-copy.heavy",
			"pages literal rows and preserves BLOBs, full audit history and exact INT64 sequence state",
		),
		hub(
			"recovery/gmail-receipt-backup.heavy",
			"copies an authenticated nonempty Gmail receipt and matching attempt through encrypted reopen",
		),
		hub(
			"recovery/native-backup-artifact.heavy",
			"frames ciphertext bound to its image snapshot and the original key",
			"detects changed ciphertext in the prefix scan without consuming delivery",
		),
		hub(
			"recovery/native-backup-images.heavy",
			"produces immutable digest metadata and ciphertext recoverable only by the original Store key",
			"reads the whole audit log before it copies it, and the copy's too, whatever was checked before",
		),
		hub(
			"recovery/native-backup-preparation.heavy",
			"holds a genuine private preparation until its original close joins",
		),
		hub(
			"recovery/native-backup-recovery-bindings.heavy",
			"preserves enrolled capsule binding across a real device epoch advance and reopen",
		),
		hub(
			"recovery/native-backup-recovery-lifetime.heavy",
			"retains actual cleanup after failed close and retires it before a successor can adopt a capsule",
		),
		hub(
			"recovery/native-backup-recovery.heavy",
			"adopts a same-key legacy capsule only after the correct recovery code",
		),
	),

	// Acceptance and suites
	waiting(
		"Approval property model: valid/forged/replayed/expired/revoked/wrong-PIN/epoch/time statements",
		"8292a5a425a1",
		{
			item: "M2.21",
			gap: "a run plays only twelve random histories of approvals: no workflow plays 500 of them, and no nightly run 10,000",
		},
		hub(
			"model/approval-commands",
			"stores after every step of a random approval history what the rules say",
		),
		hub(
			"outbox/verifier",
			"stores the owner vote without passing a two-user threshold or counting it twice",
			"consumes the PIN proof in the accepting transaction after a credential version change",
		),
	),
	proven(
		"Two executors and crash at every transition, including SCHEDULED; at most one possibly-effective request",
		"e49132037efb",
		[
			"Two executors",
			hub("outbox/claim", "lets one of two simultaneous claims win"),
			hub(
				"outbox/executor",
				"starts one request for an item, however many calls and executors ask for it",
				"leaves an item alone that another executor is sending",
			),
		],
		[
			"crash at every transition",
			hub(
				"model/store-crash-recovery.heavy",
				"recovers data and authenticated audit state after a in-transaction process crash",
				"recovers data and authenticated audit state after a after-commit process crash",
			),
			mailCrashes,
			hub(
				"outbox/settle.heavy",
				"a hub killed at 'issued' agrees with itself after the restart and sends nothing twice",
				"a hub killed at 'requested' agrees with itself after the restart and sends nothing twice",
				"a hub killed at 'storing' agrees with itself after the restart and sends nothing twice",
				"a hub killed at 'stored' agrees with itself after the restart and sends nothing twice",
			),
			hub(
				"outbox/executor.heavy",
				"sends nothing again after it was killed after its claim",
				"sends nothing again after it was killed during its request",
			),
		],
		["including SCHEDULED", scheduledCrashes],
		[
			"at most one possibly-effective request",
			hub(
				"outbox/tickets",
				"allows exactly one redemption and one dispatch across concurrent facades of the same real store",
			),
			hub(
				"outbox/claim-state-model.heavy",
				"claims every item at most once, whatever happens in between",
			),
			hub(
				"model/send-attempt-crash.heavy",
				"a mail goes out exactly once when nothing kills its hub",
			),
			hub(
				"outbox/executor-outbox",
				"ends an item UNKNOWN whose connection was cut, and never sends it again (email)",
				"ends an item UNKNOWN whose connection was cut, and never sends it again (chat)",
			),
			hub(
				"outbox/executor.heavy",
				"ends FAILED when Slack refuses it, and never asks again",
				"ends UNKNOWN when the answer proves nothing, and never asks again",
			),
			hub(
				"outbox/http-send",
				"lets only an answer of Gmail that refuses the request end an attempt: 403 as FAILED ends FAILED",
				"lets only an answer of Gmail that refuses the request end an attempt: 500 as FAILED ends UNKNOWN",
			),
		],
	),
	waiting(
		"Clock jumps, per-OS suspend, hub-down intervals, DST and 2^31−2, 2^31−1, 2^31 ms, 30-day horizon",
		"f0e79ea2f517",
		{
			item: "M2.21",
			gap: "no test suspends a real system, and the tests only simulate the time that a hub was down",
		},
		hub(
			"kernel/clock",
			"ticks through items 2^31-2, 2^31-1, 2^31 ms and 30 days ahead, reaching each exactly",
		),
		hub(
			"outbox/tick",
			"follow the wall time that the owner chose through a clock change",
			"asks for approval again after a sleep past it, and nothing is sent",
		),
		hub(
			"outbox/native-tick",
			"ends what was missed, sends what is due and keeps what comes later",
			"ends what was missed in a sleep while the monotonic clock goes on",
			"ends what was missed in a sleep while the monotonic clock stands still",
		),
	),
	waiting(
		"Restore and zero-approver recovery; bootstrap abuse and last-approver protection",
		"d0847531158a",
		{ item: "M2.12", gap: noDayRecovery },
		hub(
			"authz/native-authority.heavy",
			"CLI cannot revoke the last approver; PIN-scoped native revocation is terminal and immediate",
			"recovery primitive cannot add a second approver or reopen bootstrap",
			"restore voids old rights and real signed confirmation plus scoped PIN rechecks the pending record",
		),
		hub(
			"lifecycle/session-devices.heavy",
			"persists a restore epoch without restoring the earlier peer's approval authority",
		),
	),
	waiting(
		"Every void stops send with reason/notification; cancellation wins or claim wins atomically",
		"d3af725027eb",
		{ item: "M2.10", gap: noVoids },
		hub(
			"outbox/void",
			"ends it, its approvals and its lock for every reason, or nothing when a step fails",
		),
		endedByCause,
	),
	proven(
		"LOCKED/maintenance claims nothing; missing Temporal blocks creation, preserves approved UTC claims",
		"36c1dc72c0f9",
		[
			"LOCKED",
			hub("lifecycle/state", "issues permits only while the hub is ready"),
			hub(
				"lifecycle/scheduler",
				"stays paused while locked and opening, then needs an explicit wake after unlock",
			),
			hub(
				"outbox/executor",
				"claims only with the hub's permit and holds it until the end is stored",
			),
		],
		[
			"maintenance claims nothing",
			hub("lifecycle/state", "blocks permits, waits for open ones, then returns to ready"),
			hub(
				"lifecycle/scheduler",
				"keeps maintenance closed and resumes only after release and an explicit wake",
			),
			hub(
				"outbox/executor",
				"claims only with the hub's permit and holds it until the end is stored",
			),
			hub("outbox/tick", "read and send nothing while the gate is paused"),
		],
		[
			"missing Temporal blocks creation",
			hub(
				"outbox/scheduler",
				"fails new schedules with SCHEDULING_UNAVAILABLE while Temporal is missing",
			),
			hub(
				"outbox/propose-schedule-limits",
				"takes no new schedule, and sends what was approved before as it was approved",
			),
		],
		[
			"preserves approved UTC claims",
			hub(
				"outbox/propose-schedule-limits",
				"takes no new schedule, and sends what was approved before as it was approved",
			),
		],
	),
	waiting(
		"Hostile plugin sockets, keys, ATTACH, FFI, unlisted hosts, unpermissioned Worker and inspector",
		"4f9d282a20bf",
		{ item: "M2.21", gap: macControls },
		hub(
			"plugins/supervisor-escape.heavy",
			"refuses TCP to a loopback listener that a bare process reaches",
			"refuses local sockets and named pipes",
			"cannot read a key canary outside its grants through any API",
			"refuses addons, FFI, child processes, threads and SQLite",
			"refuses to open an inspector",
		),
		hub(
			"plugins/broker/host-fetch",
			"refuses a foreign host, another kind of plugin and an unbound instance",
		),
	),
	proven(
		"Memory/timeout watchdog, tampered/extra/linked files, hostile env/argv and runtime V8 flags",
		"15b4872d2a8b",
		[
			"Memory",
			hub(
				"plugins/supervisor-memory",
				"kills strictly above the limit, retries an unreadable pid once, then fails closed",
			),
			hub("plugins/supervisor.heavy", "kills a growing plugin above 512 MiB within two ticks"),
		],
		[
			"timeout watchdog",
			hub("plugins/supervisor.heavy", "times out a silent call and kills after the grace"),
		],
		[
			"tampered",
			hub("plugins/installer-inspect", "refuses a rewritten file and leaves that tree untouched"),
			hub("plugins/supervisor", "refuses the next spawn after a same-size rewrite"),
		],
		[
			"extra",
			hub("plugins/installer-inspect", "refuses a extra file and leaves that tree untouched"),
			hub("plugins/supervisor", "refuses the next spawn after an extra file"),
		],
		[
			"linked files",
			hub("plugins/installer-inspect", "refuses an existing target replaced by a directory link"),
			hub("plugins/supervisor", "refuses the next spawn after a hard link to a member"),
		],
		["hostile env", hub("plugins/supervisor", "passes exactly the scrubbed environment")],
		[
			"argv",
			hub(
				"plugins/supervisor",
				"spawns the exact production argv, with the data grant only when declared",
			),
		],
		[
			"runtime V8 flags",
			hub(
				"plugins/supervisor-escape.heavy",
				"aborts a plugin that changes V8 flags after start, as a crash",
			),
		],
	),
	proven(
		"Unticketed/mutated/swapped/replayed/batch/method-override requests blocked; hostile-template corpus postponed",
		"fe30072d995a",
		[
			"Unticketed",
			hub(
				"plugins/broker/host.heavy",
				"lets a channel plugin read its own account and send only what was approved, once",
			),
			hub(
				"plugins/broker/channel/decision",
				"denies an unticketed send and disables the plugin on every profile",
			),
		],
		[
			"mutated",
			hub(
				"plugins/broker/hostile-send.heavy",
				"refuses an approved request that the plugin changed, and uses up its ticket",
			),
			hub(
				"plugins/broker/host-fetch",
				"refuses a ticket for other bytes, and burns it for the right ones",
			),
		],
		[
			"swapped",
			hub(
				"plugins/broker/hostile-send.heavy",
				"refuses the ticket of another approved message, with the bytes of either",
			),
		],
		[
			"replayed",
			hub(
				"plugins/broker/hostile-send.heavy",
				"sends a message once, however often its ticket comes back",
			),
		],
		[
			"batch",
			hub(
				"plugins/broker/hostile-send.heavy",
				"refuses several sends in one request and a send under another method",
			),
		],
		[
			"method-override requests blocked",
			hub(
				"plugins/broker/hostile-send.heavy",
				"refuses several sends in one request and a send under another method",
			),
			hub(
				"plugins/broker/channel/decision",
				"refuses method override headers and invalid header lists",
			),
		],
	),
	postponed(
		"Postponed for pilot: hostile tool outside-lookup/secret-URL/write/ws egress and poisoned discovery refuse/quarantine",
		"66ee306ccaa2",
		toolHost,
	),
	proven(
		"Audit tampering detected; no SQLite header; wrong key fail closed",
		"97504be64a0f",
		[
			"Audit tampering detected",
			hub("store/audit", "detects row tampering and truncation against the committed head"),
			hub(
				"audit/checked-rows",
				"that another program made between two transactions",
				"that something wrote into the file past SQLite",
			),
		],
		[
			"no SQLite header",
			hub("store/store", "persists encrypted pages, verifies the key and refuses overwrite"),
			hub(
				"store/kept-native",
				"refuses an encrypted-to-unkeyed online backup while a real plaintext control succeeds",
			),
		],
		[
			"wrong key fail closed",
			hub("store/store", "persists encrypted pages, verifies the key and refuses overwrite"),
			hub("store/audit", "rejects the wrong HMAC key and arbitrary content metadata"),
		],
	),
	proven(
		"Core claim-time SendPolicy holds with and without fake-commercial; hostile module cannot skip approval or reach secrets/core",
		"edc39cb0467b",
		[
			"Core claim-time SendPolicy holds with and without fake-commercial",
			hub(
				"outbox/claim",
				"asks the send policy last, about exactly this message, with no transaction open (free)",
				"asks the send policy last, about exactly this message, with no transaction open (fake-commercial)",
				"stores nothing if the policy denies",
			),
			hub(
				"outbox/policy-modules",
				"stop an approval, and an item approved before they came, by way of fc-rules",
				"is asked anew each time, and an earlier yes is worth nothing",
			),
			refusedByPolicy,
		],
		[
			"hostile module cannot skip approval",
			hub(
				"outbox/policy-modules",
				"stop an approval, and an item approved before they came, by way of policy-allow",
				"is not even asked if nobody has approved the item",
				"is not even asked if one of two approvals is missing",
				"can't make up for an approval that is missing",
				"can't make up for an approval that is used",
				"can't make up for an approval that was taken back",
				"can't make up for an approval from a device that is revoked",
				"can't make up for a wrong PIN, a wrong signature or a used challenge",
			),
			hub("outbox/verifier-policy", "stores nothing if their policy needs no approval"),
		],
		[
			"or reach secrets",
			hub(
				"outbox/policy-modules",
				"is told exactly what the contract names, as frozen data (email)",
				"is told exactly what the contract names, as frozen data (chat)",
			),
			hub(
				"extensions/hostile",
				"receives only the frozen contract surface",
				"keys every module database before any module code runs and keeps no master key",
			),
		],
		[
			"core",
			hub("outbox/policy-modules", "can't change the message that goes out"),
			hub("extensions/free", "surface-probe is captured"),
			hub(
				"extensions/hostile",
				"gives a hostile module nothing through constructors, callers or this",
			),
		],
	),
	waiting(
		"Host-channel fuzz, Node internal frames, descriptor reinstatement and output/backpressure bounds",
		"34d089e8de29",
		{
			item: "M2.21",
			gap: "the frames are fuzzed from one fixed seed only; a longer run with other seeds is missing",
		},
		hub(
			"plugins/supervisor-frames",
			"never throws, ends in one violation or valid frames, and emits nothing after a violation",
		),
		hub(
			"plugins/supervisor-platform.heavy",
			"processes a flood of small notifications with bounded hub memory",
		),
	),
	waiting(
		"Migration upgrades/rebuild/rollback, store canaries and macOS descriptor/full-flush follow-ups",
		"6839efc3e58c",
		{
			item: "M2.1",
			gap: "no test watches the full flushes on macOS, and no automatic run starts the hub's unit tests there",
		},
		hub(
			"lifecycle/session-upgrade.heavy",
			"finishes an upgrade a hard kill interrupted, and each run's copy opens as the hub it was",
		),
		hub(
			"model/store-crash-recovery.heavy",
			"recovers data and authenticated audit state after a in-transaction process crash",
			"recovers data and authenticated audit state after a after-commit process crash",
		),
		hub(
			"store/temp-files.heavy",
			"observes live plaintext FILE controls and no temporary files under production MEMORY",
		),
	),
	waiting(
		"Rotation and deleted text require both secure-delete controls, WAL truncation and macOS-flushed copies",
		"72e6338d864f",
		{ item: "M2.12", gap: "no test checks the flushed copies of a rotation on macOS" },
		hub(
			"store/deleted-text.heavy",
			"scrubs a deleted message from the decrypted pages only with both secure-delete settings",
			"keeps a deleted row in older -wal frames through a PASSIVE checkpoint until HubStore.checkpoint()",
		),
	),
	proven(
		"BackupTarget excludes Slack classes across drafts/revisions/outbox/attempts and never receives plugin KV",
		"2eb8c4b26b37",
		[
			"BackupTarget excludes Slack classes across drafts/revisions/outbox/attempts",
			hub(
				"recovery/native-backup-artifact.heavy",
				"hands a registered backup target nothing of a backup with Slack drafts, revisions, outbox items and attempts",
			),
			hub(
				"lifecycle/session",
				"opens without a backup target, and only the hub's own configuration can allow one",
			),
			hub(
				"extensions/free",
				"keeps backup refusals frozen as the Slack classes and the renewal window",
				"backup-refuses-mutated is captured",
			),
		],
		[
			"never receives plugin KV",
			hub(
				"extensions/free",
				"hands a backup target neither hub state nor plugin KV: only its contract and the registry name one",
			),
		],
	),
	waiting(
		"macOS claim/attempt durability and crash/flush behavior",
		"3a810982db13",
		{
			item: "M2.21",
			gap: "no automatic run on macOS has a crash test of a claim, an attempt, a snapshot, a backup or a rotation",
		},
		hub(
			"model/store-crash-recovery.heavy",
			"recovers data and authenticated audit state after a after-commit process crash",
		),
		mailCrashes,
	),
	waiting(
		"Older whole-file rollback and restored scheduled items never send",
		"b96b700c6794",
		{
			item: "M2.21",
			gap: "the tests that put an older copy of the whole database back look only at the store and its audit log, not at what the hub would send then",
		},
		hub(
			"audit/checked-rows",
			"is found in one transaction when the whole file is set back or swapped",
			"is found in two transactions when the whole file is set back or swapped",
		),
		hub(
			"recovery/native-restore-install.heavy",
			"holds nothing approved, claimable or connected from the archive",
		),
	),

	// Threats
	proven(
		"Agent proposes an exfiltrating send",
		"693a1122749f",
		[
			"enforce refusal of postponed proposals",
			hub(
				"outbox/propose",
				"refuses SMS, agent proposals and fractional schedule minutes without mutation",
			),
		],
		[
			"no unauthorized claim",
			hub(
				"identity/challenges",
				"checks ES256 before spending the PIN and burns a wrong-domain signature",
			),
			hub(
				"outbox/claim-state",
				"refuses while the approving device may not approve",
				"refuses an item that asks for less than today's rule for approvals",
				"refuses an approval that is missing, settled or was added later",
			),
		],
		[
			"flags",
			hub("outbox/propose", "requires independently recomputed native flags DATA"),
			hub(
				"outbox/verifier",
				"requires acknowledgements before issuing authority and preserves their exact hash",
			),
		],
		[
			"PIN",
			hub(
				"identity/challenges",
				"accepts a native TLS owner's exact signed send once with the real PIN",
				"requires a new challenge after a real wrong PIN and counts exactly one attempt",
			),
		],
		[
			"Retained hub authz",
			hub("outbox/claim-state", "refuses while the approving device may not approve"),
		],
		[
			"verifier",
			hub(
				"outbox/verifier",
				"stores the owner vote without passing a two-user threshold or counting it twice",
			),
		],
		[
			"model",
			hub(
				"model/send-approval-integrity",
				"send approval integrity email fault=signature-bit repair=correct-first",
			),
		],
	),
	proven(
		"Malicious plugin sends or alters a send",
		"f09d0451da57",
		[
			"Broker",
			hub(
				"plugins/broker/host.heavy",
				"lets a channel plugin read its own account and send only what was approved, once",
				"gives an AI plugin its answer whole or as a stream, never the key, and stops with it",
			),
			hub(
				"plugins/broker/hostile-send.heavy",
				"refuses an approved request that the plugin changed, and uses up its ticket",
				"refuses several sends in one request and a send under another method",
			),
		],
		[
			"ticket",
			hub(
				"plugins/broker/hostile-send.heavy",
				"refuses the ticket of another approved message, with the bytes of either",
				"sends a message once, however often its ticket comes back",
			),
			hub("outbox/tickets", "durably burns a found ticket after body mismatch before refusing"),
		],
		[
			"renderers",
			hub(
				"plugins/broker/hostile-send.heavy",
				"sends the approved bytes once for an honest plugin",
			),
			hub(
				"outbox/renderers/native",
				"recomputes a mutated owned output rather than accepting its earlier projection",
				"refuses changed actual body bytes against the approved projection",
			),
		],
		[
			"escape suites",
			hub(
				"plugins/supervisor-escape.heavy",
				"refuses TCP to a loopback listener that a bare process reaches",
				"refuses local sockets and named pipes",
				"refuses DNS, resolver queries and UDP, even to test-owned loopback ports",
			),
		],
	),
	waiting(
		"Plugin sandbox escape",
		"911be8fc0a2f",
		{ item: "M2.21", gap: macControls },
		hub(
			"plugins/supervisor-escape.heavy",
			"refuses DNS, resolver queries and UDP, even to test-owned loopback ports",
			"writes no diagnostic report or heap snapshot outside its grants",
			"refuses addons, FFI, child processes, threads and SQLite",
		),
	),
	proven(
		"Memory exhaustion",
		"184c990bc2f2",
		[
			"Required three-OS memory",
			hub(
				"plugins/supervisor-memory",
				"kills strictly above the limit, retries an unreadable pid once, then fails closed",
			),
			hub("plugins/supervisor.heavy", "kills a growing plugin above 512 MiB within two ticks"),
		],
		[
			"timeout heavy suite",
			hub("plugins/supervisor.heavy", "times out a silent call and kills after the grace"),
		],
	),
	proven(
		"Worker permission escape",
		"2698596179ce",
		[
			"No-worker-grant argv snapshot",
			hub(
				"plugins/supervisor",
				"spawns the exact production argv, with the data grant only when declared",
			),
		],
		[
			"native Worker refusal control",
			hub(
				"plugins/supervisor.heavy",
				"holds no write, network, child-process, thread, addon or WASI permission, and no inspector",
			),
			hub(
				"plugins/supervisor-escape.heavy",
				"refuses addons, FFI, child processes, threads and SQLite",
			),
		],
	),
	waiting(
		"Plugin opens/signals inspector",
		"8668aad7ffd8",
		{
			item: "M2.21",
			gap: "no test checks on each system that a running hub refuses the inspector",
		},
		hub("plugins/supervisor-escape.heavy", "refuses to open an inspector"),
		hub(
			"plugins/broker/addresses",
			"keeps fixed and current-bind ports denied without caller additions",
		),
		hub("lifecycle/preflight", "refuses no flags with LAUNCH_FLAGS"),
	),
	proven(
		"Malicious package or rug-pull update",
		"709cde77e1fd",
		[
			"Integrity",
			hub(
				"plugins/installer",
				"checks exact compressed integrity before unpack or filesystem writes",
				"refuses an unpinned version or unknown install id before archive parsing",
			),
		],
		[
			"discovery digests",
			hub("plugins/discovery/surface", "distinguishes the first pin from a stable pin and drift"),
			hub(
				"plugins/activation/service",
				"refuses a release that now expects another surface than the reviewed one",
				"quarantines a plugin that answers with another surface than the approved one",
			),
		],
		[
			"reviewed generation",
			hub(
				"plugins/activation/service",
				"needs the review, a fresh file check and the owner's approval, in that order",
				"refuses a file changed after the review",
				"can't be switched on or run, even with every row of one that is on",
			),
			hub(
				"installer/native-app-admission.heavy",
				"switches a signed release's plugin on, over to its candidate and off",
			),
		],
		[
			"quarantine suites",
			hub(
				"plugins/activation/switched-off",
				"hear of quarantine once it is committed and the processes have lost their authority",
			),
		],
	),
	postponed("Tool poisoning/rug pull (postponed for pilot)", "1c3a47ec77ad", toolHost),
	postponed("Tool plugin exfiltrates/beacons (postponed for pilot)", "f8f2ae1920c1", toolHost),
	postponed(
		"Calendar address theft (postponed for pilot)",
		"d3c065684d13",
		"secret calendar URLs are postponed historical requirements",
	),
	proven(
		"Replay/edit/double-send/crash",
		"6601ec4c3065",
		[
			"Verifier",
			hub(
				"identity/challenges",
				"accepts a native TLS owner's exact signed send once with the real PIN",
				"binds issued bytes, audience, epoch, device, nonce and the entire send window",
			),
			hub(
				"outbox/verifier",
				"refuses structural targets, forged approvals and edited authenticated approval rows",
			),
		],
		[
			"claim",
			hub("outbox/claim", "lets one of two simultaneous claims win"),
			hub(
				"outbox/claim-state",
				"spends its approvals and its draft lock and moves it on, once",
				"refuses an approval that signed something else",
				"refuses an item that differs from what was approved, even with a valid signature",
				"refuses when the draft, its lock or its facts changed",
			),
			hub(
				"outbox/tickets",
				"allows exactly one redemption and one dispatch across concurrent facades of the same real store",
			),
		],
		["model with crash at each step", mailCrashes],
	),
	proven(
		"Early/late/duplicate scheduled send",
		"e3b25cd9037e",
		[
			"Scheduling",
			hub(
				"outbox/native-tick",
				"ends what was missed, sends what is due and keeps what comes later",
			),
			hub("outbox/tick", "asks for approval again after a sleep past it, and nothing is sent"),
			scheduledCrashes,
		],
		[
			"property suites",
			hub(
				"outbox/tick",
				"never ask for a claim outside the window, and do ask when both are inside it",
				"go one at a time in an account and reach an end, whatever comes back",
			),
			hub(
				"outbox/claim-state-model.heavy",
				"claims every item at most once, whatever happens in between",
			),
		],
		[
			"two-clock controls",
			hub(
				"outbox/claim",
				"follows the later clock at the end of a scheduled item and the earlier one at its start",
				"waits if the provider's time is not this account's, too old or far from the hub's",
				"is checked again after the policy's answer, with both clocks",
			),
			hub(
				"outbox/tick",
				"never send what the provider's clock has missed, and end it when the hub's clock agrees",
			),
		],
	),
	waiting(
		"Stale approval after world changes",
		"2835b0cb2dd7",
		{ item: "M2.10", gap: noVoids },
		hub(
			"outbox/claim-state",
			"refuses while the approving device may not approve",
			"refuses after the epoch moved on",
		),
		refusedByPolicy,
		endedByCause,
	),
	proven(
		"Schedule manipulation by agents/inbound",
		"655cc459d96a",
		[
			"Retained draft lock",
			hub(
				"outbox/propose",
				"takes the real draft lock at propose and persists exact immutable data with ID-only audit/events",
			),
			hub(
				"drafts/freeze",
				"freezes actual email revision hashes and keeps the lock through one-use consumption",
				"freezes actual chat revision hashes and keeps the lock through one-use consumption",
			),
		],
		[
			"authority/principal refusals",
			hub(
				"outbox/propose",
				"requires the actual current TLS peer for proposals and edits",
				"refuses SMS, agent proposals and fractional schedule minutes without mutation",
			),
		],
		[
			"inbound-only-holds rule",
			hub(
				"outbox/tick",
				"needs approval again after a new reply, unless its owner chose to send anyway",
			),
			hub("outbox/native-tick", "needs a new approval after a reply that only its claim finds"),
		],
	),
	waiting(
		"Restore rollback",
		"2527020433df",
		{
			item: "M2.12",
			gap: "no test restores a backup on a second machine while the first hub is still there",
		},
		hub(
			"recovery/native-restore-install.heavy",
			"holds nothing approved, claimable or connected from the archive",
		),
	),
	waiting(
		"Approver bootstrap abuse",
		"dc372022498f",
		{ item: "M2.12", gap: noDayRecovery },
		hub(
			"authz/native-authority.heavy",
			"bootstrap rolls owner, PIN, confirmation and audit back together and burns its prepared handle",
			"recovery primitive cannot add a second approver or reopen bootstrap",
		),
		hub(
			"authz/restore-bootstrap.heavy",
			"replaces an original PIN once, resets its lock and invalidates old material without changing ordinary install",
		),
	),
	proven(
		"Canonicalization tricks",
		"6023069315fb",
		[
			"use merged codecs",
			hub(
				"identity/challenges",
				"replays the shared strict codec vectors used before native challenge admission",
			),
		],
		[
			"Hub verifier",
			hub(
				"identity/challenges",
				"replays the shared strict codec vectors used before native challenge admission",
			),
		],
		[
			"renderer vectors",
			hub(
				"outbox/renderers/gmail-rfc5322",
				"matches the independently pinned ASCII MIME and entire outer-wire hash",
			),
			hub(
				"outbox/renderers/catalog",
				"uses exact delivered UTF-8 wire bytes, one footer LF and no MIME stamp fields",
			),
		],
	),
	proven(
		"Stolen device/key",
		"ea3881d71ef3",
		[
			"PIN",
			hub(
				"identity/challenges",
				"requires a new challenge after a real wrong PIN and counts exactly one attempt",
			),
		],
		[
			"lockout",
			hub(
				"identity/pin",
				"counts concurrent failures without lost updates and locks for fifteen minutes",
			),
		],
		[
			"current-device tests",
			hub(
				"authz/native-authority.heavy",
				"CLI cannot revoke the last approver; PIN-scoped native revocation is terminal and immediate",
			),
			hub("outbox/claim-state", "refuses while the approving device may not approve"),
			hub("authz/dev-key-class.heavy", "gives a stored dev key no authority in the built hub"),
			hub(
				"authz/native-peer-adversarial.heavy",
				"refuses forged peers, candidate copies, cross-registry peers and native facades",
				"refuses a valid wire claim after its actual native TLS peer closes",
			),
			hub(
				"authz/native-peer-close-handshake.heavy",
				"issues no native peer when accepted TCP completes TLS after shutdown begins",
			),
			hub(
				"authz/native-peer-lifecycle.heavy",
				"refuses a listen after close without starting a listener",
			),
		],
	),
	proven(
		"SSRF/DNS rebinding",
		"e0ecf6799471",
		[
			"Shared resolve-then-connect",
			hub(
				"plugins/broker/addresses",
				"checks every DNS answer, refusing mixed scope or one forbidden member",
				"refuses a failed family rather than using partial DNS success",
			),
			hub("plugins/broker/endpoint", "resolves again on every invocation when DNS changes"),
			hub(
				"plugins/broker/pinned-https",
				"pins one DNS resolution and checks the original TLS name and Host before sending",
				"refuses a real redirect without opening its destination",
			),
			hub(
				"plugins/broker/test-routes-public.heavy",
				"leaves out of every built file what makes test routes",
			),
		],
		[
			"address matrix",
			hub(
				"plugins/broker/addresses",
				"reports ::1 as loopback without granting a connection",
				"reports 10.1.2.3 as private without granting a connection",
				"reports fd12::1 as private without granting a connection",
				"reports 100.64.1.2 as carrier-grade-nat without granting a connection",
				"reports fe80::1 as link-local without granting a connection",
				"folds ::ffff:8.8.8.8 for native deny comparisons but refuses mapped DNS answers",
				"refuses special-use 198.18.0.1 even under a local rule",
				"refuses special-use :: even under a local rule",
				"classifies metadata 169.254.169.254 before local admission",
				"classifies metadata fd00:ec2::254 before local admission",
			),
		],
	),
	waiting(
		"Theft of disk/backups/logs",
		"a5ecc4f7c88b",
		{
			item: "M2.12",
			gap: "no test looks for planted secrets in a backup, in the copy before an upgrade or in what the processes print",
			files: ["apps/hub/test/model/stored-secrets.heavy.test.ts"],
		},
		hub(
			"store/review-security",
			"keeps content and key canaries out of live and checkpointed db/WAL/SHM bytes",
		),
		hub(
			"credentials/sealing",
			"keeps no secret in any table or file through rotation, revoke and a checkpoint",
		),
		hub(
			"identity/storage.heavy",
			"finds synthetic private key and PIN plaintext controls but no such bytes in production files",
		),
	),
	proven(
		"Extension weakens gate",
		"3ef753584db5",
		[
			"Restrict-only",
			hub(
				"extensions/policy",
				"AND-s every policy: require takes the most approvals, deny wins",
				"denies an allow result",
			),
			hub(
				"extensions/free",
				"never decides or grants more than the free floor at propose, claim and retry",
			),
		],
		[
			"fail-closed",
			hub(
				"extensions/policy",
				"denies a rejection",
				"denies a policy still running after two seconds",
			),
		],
		[
			"hostile fake-commercial suites",
			hub(
				"extensions/hostile",
				"receives only the frozen contract surface",
				"gives a hostile module nothing through constructors, callers or this",
			),
			hub(
				"extensions/free",
				"policy-allow is denied",
				"policy-hang is denied",
				"workspace-truthy is denied",
				"backup-refuses-mutated is captured",
				"audit-throw is isolated",
				"surface-probe is captured",
				"late-register is refused",
			),
		],
	),
	outside("Other §9.2 rows", "bf7b79ac50d6", "Explicitly outside M2"),

	// CI
	waiting("Ready PR lint/typecheck/unit/integration/build and vendor-guard", "3b727137a7ab", {
		item: "M2.1",
		gap: "no automatic run starts the hub's unit tests on macOS",
	}),
	waiting(
		"Security property/scheduling/escape/SSRF/authz/canary/host-channel suites",
		"eee8b1bef49f",
		{
			item: "M2.22",
			gap: "the security workflow runs only the approval property: the other suites run among the hub's own tests, and no workflow runs this gate",
		},
	),
	waiting(
		"Plugin contract conformance",
		"eb8315f1f914",
		{
			item: "M2.15–M2.19",
			gap: "the test kit has no runConformance yet, the supervisor names no listener for a channel's lease, and the broker has no rule for the model list of a compatible server",
		},
		hub(
			"plugins/contracts/plugin-contracts.heavy",
			"asks this hub every case of the kit, or says why not",
			"needs no more processes and makes no other requests than expected",
		),
		hub(
			"plugins/contracts/kit-rules",
			"has the kit let the same gmail-v1 requests through as this hub",
			"has the kit let the same slack-v1 requests through as this hub",
		),
	),
	waiting("Nightly 10k property runs, macOS escapes, fuzz/soak", "7f9f88ab5be3", {
		item: "M2.21",
		gap: "no nightly run starts the escape suite on macOS, a longer fuzz run or a soak test",
	}),
	outside(
		"E2E, MCP conformance, OAuth AS, Rust vectors and template smoke",
		"2d6fbc64cb09",
		"M2 does not claim later features exist",
	),
	outside(
		"Python, Android host, mobile, Docker and release workflows",
		"3cfbf8e82b86",
		"retained M10 release owner",
	),
	waiting("Whole-file audit rollback anchor", "3f46a0d32088", {
		item: "M2.1",
		gap: "the audit chain has no anchor outside the database yet; the owner decides whether it needs one",
	}),
	proven(
		"Pure known-sync-folder name classification",
		"1936a295114a",
		[
			"Pure",
			hub(
				"kernel/data-directory",
				"keeps the Hub shim bound to the one canonical predicate",
				"bounds the input in UTF-16 code units without requiring native path spelling",
			),
		],
		[
			"known-sync-folder name classification",
			hub(
				"kernel/data-directory",
				"recognizes the complete OneDrive family component",
				"recognizes the complete Dropbox family component",
				"recognizes the complete Google Drive family component",
				"recognizes the complete iCloud family component",
				"recognizes the complete Nextcloud family component",
				"recognizes the complete Syncthing family component",
				"recognizes the complete Box family component",
				"recognizes the complete My Drive family component",
				"recognizes the complete Shared drives family component",
				"recognizes adjacent Apple managed-container components",
				"does not turn lookalikes, unrelated names or isolated Apple names into matches",
			),
		],
	),
	waiting(
		"Interrupted first-run recovery and synced-data-folder startup refusal",
		"ef825c17c181",
		{
			item: "M2.11",
			gap: "how an interrupted first start recovers isn't settled: until then the hub refuses every later start",
		},
		hub(
			"lifecycle/session.heavy",
			"refuses every later open after a hard kill between file creation and audit genesis",
		),
		hub(
			"kernel/data-folder.heavy",
			"refuses a second process at once and frees the lock when the holder is killed",
		),
	),
	outside("FTS kept-test absorption", "262312e22343", "land with the content namespace"),
];

const windowsOnly: readonly System[] = ["win32"];

// Unit tests that skip themselves on other systems without a requires: tag. Only this list tells
// such a test from one that was switched off.
export const selfSkipping: readonly {
	readonly file: string;
	readonly title: RegExp;
	readonly on: readonly System[];
}[] = [
	{
		file: "apps/hub/test/store/rotation.test.ts",
		title: /^refuses Windows trailing-dot and trailing-space aliases/,
		on: windowsOnly,
	},
	{
		file: "packages/bounded-files/test/reader.test.ts",
		title: /^refuses case-variant spellings/,
		on: ["win32", "darwin"],
	},
	{
		file: "packages/bounded-files/test/reader.test.ts",
		title: /^refuses (?:a lowercase drive letter|an 8\.3 short-name ancestor)/,
		on: windowsOnly,
	},
	{
		file: "packages/bounded-files/test/sharing.test.ts",
		title: /^on Windows refuses existing /,
		on: windowsOnly,
	},
	{
		file: "packages/bounded-files/test/sharing.test.ts",
		title: /^keeps ordinary POSIX sharing behavior/,
		on: ["linux", "darwin"],
	},
	{ file: "apps/cli/test/discovery-links.test.ts", title: /junction/, on: windowsOnly },
	{
		file: "apps/cli/test/discovery-native-realpath.test.ts",
		title: /junction|volume|8\.3|short alias|short-name|UNC|global|extended|nested/,
		on: windowsOnly,
	},
	{
		file: "apps/cli/test/discovery-native-realpath.test.ts",
		title: /case-aliased|different-case/,
		on: ["win32", "darwin"],
	},
];
