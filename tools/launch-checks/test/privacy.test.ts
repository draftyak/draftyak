import { once } from "node:events";
import { readFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { createRecorder, type Destination, observeLocalTcp } from "@draftyak/egress-recorder";
import { expect, onTestFinished, test } from "vitest";
import {
	checkPrivacyDocument,
	type PrivacyCapture,
	privacyFamilies,
	privacyTriggers,
	readPrivacyCaptures,
	reconcilePrivacy,
} from "../src/privacy.ts";
import {
	type Attempt,
	attemptsOf,
	completeCaptures,
	familyName,
	observerFor,
	policy,
	record,
	rowOf,
	table,
	without,
} from "./helpers/privacy-fixture.ts";

const complete = await completeCaptures();
const file = "docs/launch/privacy-check.md";
const send = "| gmail-send | hub | gmail.googleapis.com | 443 | tcp |";
const declared: Destination = { host: "gmail.googleapis.com", port: 443, transport: "tcp" };
const elsewhere: Destination = { host: "elsewhere.example", port: 443, transport: "tcp" };
const undeclared = (sequence: number, outcome = "succeeded", trigger = "gmail-send") => ({
	trigger,
	rule: `attempt with sequence ${sequence} (${outcome}) has an undeclared caller or destination`,
});
const unwatched = (caller: string, trigger = "gmail-send") => ({
	trigger,
	rule: `capture does not watch ${caller}`,
});

/** Changes one piece of a fixture. */
function changed(source: string, from: string, to: string): string {
	if (source.split(from).length !== 2) throw new Error("the change does not fit the fixture");
	return source.replace(from, () => to);
}

function line(source: string, text: string): number {
	return source.split("\n").findIndex((entry) => entry.startsWith(text)) + 1;
}

/** The problems that remain when one trigger's capture is replaced and all others are perfect. */
function reconcile(capture: PrivacyCapture | undefined, source = table) {
	const trigger = capture?.trigger ?? "gmail-send";
	const captures = complete.flatMap((entry) =>
		entry.trigger === trigger ? (capture ?? []) : entry,
	);
	return reconcilePrivacy(source, policy, captures).problems;
}

function rules(source: string, policySource = policy): string[] {
	return checkPrivacyDocument(source, policySource).problems.map(({ at, trigger, rule }) =>
		[at, trigger, rule].filter(Boolean).join(": "),
	);
}

test("one clean capture per trigger reconciles a settled table", () => {
	expect(reconcilePrivacy(table, policy, complete)).toEqual({
		problems: [],
		openDestinations: 0,
		reconciledTriggers: privacyTriggers.length,
	});
});

test("an undeclared address is reached, recorded and refused", async () => {
	let connections = 0;
	const server = createServer((socket) => {
		connections++;
		socket.destroy();
	}).listen(0, "127.0.0.1");
	onTestFinished(() => {
		server.close();
	});
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	const observers = [observerFor("hub"), observerFor("channel-gmail")];
	const recorder = createRecorder({ profile: "test", observers });
	const observer = recorder.observer("hub-point");
	const plugin = recorder.observer("channel-gmail-point");
	await observer.observe(declared, {
		policy: () => true,
		resolve: () => undefined,
		connect: () => undefined,
	});
	expect(await observeLocalTcp(observer, port)).toMatchObject({ outcome: "succeeded" });
	for (const point of [observer, plugin]) {
		await point.scanCanary(Buffer.from("canary"), [Buffer.from("clean")]);
		point.complete();
	}
	const result = recorder.finish();
	expect(connections).toBe(1);
	expect(JSON.parse(result).attempts[1].destination).toMatchObject({ host: "127.0.0.1", port });

	const problems = reconcile({ trigger: "gmail-send", observers, result });
	expect(problems).toEqual([undeclared(1)]);
	expect(JSON.stringify(problems)).not.toMatch(new RegExp(`127\\.0\\.0\\.1|${port}`));
});

test.each(["succeeded", "refused", "failed"] as const)(
	"a %s attempt counts, declared or not",
	async (outcome) => {
		const attempt = (destination: Destination): Attempt => ({
			caller: "hub",
			destination,
			outcome,
		});
		expect(reconcile(await record("gmail-send", [attempt(declared)]))).toEqual([]);
		expect(reconcile(await record("gmail-send", [attempt(declared), attempt(elsewhere)]))).toEqual([
			undeclared(1, outcome),
		]);
	},
);

test.each<Partial<Destination & { caller: string }>>([
	{ caller: "channel-gmail" },
	{ host: "other.example" },
	{ host: "a.gmail.googleapis.com" },
	// Another trigger's address.
	{ host: "slack.com" },
	{ port: 8443 },
	{ transport: "udp" },
])("refuses an attempt that differs from its row in %o", async ({ caller = "hub", ...change }) => {
	const destination = { ...declared, ...change };
	expect(reconcile(await record("gmail-send", [{ caller, destination }]))).toEqual([
		undeclared(0),
		{
			at: `${file}:${line(table, send)}`,
			trigger: "gmail-send",
			rule: "declared but never attempted",
		},
	]);
});

test("a caller is its kind and its name", async () => {
	const settled = changed(table, send, send.replace("hub", "channel-gmail"));
	const right = await record("gmail-send", [{ caller: "channel-gmail", destination: declared }]);
	expect(reconcile(right, settled)).toEqual([]);
	for (const [source, capture, from, to, caller] of [
		[settled, right, "plugin", "hub", "channel-gmail"],
		[table, complete.find(({ trigger }) => trigger === "gmail-send"), "hub", "plugin", "hub"],
	] as const) {
		const posing = JSON.parse(
			JSON.stringify(capture)
				.replaceAll(`"kind":"${from}"`, `"kind":"${to}"`)
				.replaceAll(`\\"kind\\":\\"${from}\\"`, `\\"kind\\":\\"${to}\\"`),
		);
		expect(reconcile(posing, source).slice(0, 2)).toEqual([unwatched(caller), undeclared(0)]);
	}
});

test("a capture cannot leave out who contacted an undeclared address", async () => {
	const attempts = [
		...attemptsOf("gmail-send"),
		{ caller: "channel-gmail", destination: elsewhere },
	];
	const capture = await record("gmail-send", attempts);
	expect(reconcile(capture)).toEqual([undeclared(1)]);
	expect(reconcile(without(capture, "channel-gmail"))).toEqual([unwatched("channel-gmail")]);
});

test("a capture has to watch the hub and the plugins of each PRIVACY.md row of its trigger", () => {
	const plugins = [
		["channel-gmail", "channel-slack"],
		["channel-gmail"],
		["channel-slack"],
		["ai-messages-api", "ai-responses-api", "ai-chat-completions"],
		["ai-chat-completions"],
	];
	expect(plugins).toHaveLength(privacyFamilies.length);
	for (const capture of complete) {
		const { trigger } = capture;
		const needed = plugins.filter((_, index) => privacyFamilies[index]?.triggers.includes(trigger));
		for (const caller of new Set(needed.flat()))
			expect(reconcile(without(capture, caller))).toEqual([unwatched(caller, trigger)]);
		expect(reconcile(without(capture, "hub"))).toEqual([
			unwatched("hub", trigger),
			{ trigger, rule: "capture holds no attempt" },
		]);
	}
});

test("Slack's socket row covers subdomains of slack.com only", async () => {
	const trigger = "slack-send";
	const sendTo = (host: string) =>
		record(trigger, [{ caller: "hub", destination: { ...declared, host } }]);
	const row = "| slack-send | hub | slack.com | 443 | tcp |";
	const socket = changed(table, row, row.replace("slack.com", "*.slack.com"));
	for (const host of ["wss-primary.slack.com", "a.b.slack.com"])
		expect(reconcile(await sendTo(host), socket)).toEqual([]);
	for (const host of ["slack.com", "evilslack.com", "slack.com.example", "slack.example"])
		expect(reconcile(await sendTo(host), socket)[0]).toEqual(undeclared(0, "succeeded", trigger));
});

test("each trigger needs one capture, and a capture a known trigger", () => {
	const trigger = "gmail-send";
	expect(reconcile(undefined)).toEqual([{ trigger, rule: "no capture" }]);
	expect(reconcilePrivacy(table, policy, []).problems).toEqual(
		privacyTriggers.map((name) => ({ trigger: name, rule: "no capture" })),
	);
	const own = complete.filter((capture) => capture.trigger === trigger);
	expect(reconcilePrivacy(table, policy, [...complete, ...own])).toMatchObject({
		problems: [{ trigger, rule: "more than one capture" }],
		reconciledTriggers: privacyTriggers.length - 1,
	});
	const unknown = own.map((capture) => ({ ...capture, trigger: "canary-trigger" }));
	expect(reconcilePrivacy(table, policy, [...unknown, ...complete]).problems).toEqual([
		{ rule: "capture 1 has an unknown trigger" },
	]);
});

test("every declared address has to be attempted", async () => {
	const trigger = "slack-send";
	const row = rowOf(trigger, 2);
	const second = row.replace("slack.com", "*.slack.com");
	const source = changed(table, row, `${row}\n${second}`);
	const at = `${file}:${line(source, second)}`;
	expect(reconcile(await record(trigger, attemptsOf(trigger)), source)).toEqual([
		{ at, trigger, rule: "declared but never attempted" },
	]);
	expect(reconcile(await record(trigger, []))).toEqual([
		{ trigger, rule: "capture holds no attempt" },
	]);
});

test("refuses captures that the recorder's own reader refuses", async () => {
	const trigger = "gmail-send";
	const good = await record(trigger, attemptsOf(trigger));
	const observers = [observerFor("hub")];
	const lifecycle = (use: "start" | "fail" | "complete" | "nothing"): PrivacyCapture => {
		const recorder = createRecorder({ profile: "test", observers });
		const observer = use === "nothing" ? undefined : recorder.observer("hub-point");
		if (use === "fail") observer?.fail();
		if (use === "complete") observer?.complete();
		return { trigger, observers, result: recorder.finish() };
	};
	const edited = (from: string, to: string): PrivacyCapture => ({
		...good,
		result: changed(good.result, from, to),
	});
	for (const [capture, code] of [
		[lifecycle("nothing"), "OBSERVATION_MISSING"],
		[lifecycle("fail"), "OBSERVATION_FAILED"],
		[lifecycle("start"), "OBSERVATION_FAILED"],
		[lifecycle("complete"), "CANARY_UNOBSERVED"],
		[edited('"state":"complete"}]', '"state":"active"}]'), "INCOMPLETE_RESULT"],
		[edited('"outcome":"succeeded"', '"outcome":"pending"'), "INCOMPLETE_RESULT"],
		[await record(trigger, attemptsOf(trigger), "a fixture canary here"), "CANARY_MATCHED"],
		[edited('"version":1', '"version":2'), "UNSUPPORTED_RESULT"],
		[{ ...good, observers: [observerFor("channel-gmail")] }, "COVERAGE_MISMATCH"],
		[{ ...good, observers: [] }, "INVALID_RESULT"],
		[{ ...good, result: good.result.slice(0, -1) }, "INVALID_RESULT"],
		[{ ...good, result: `${good.result}${" ".repeat(1024 * 1024)}` }, "INVALID_RESULT"],
	] as const)
		expect(reconcile(capture), code).toEqual([{ trigger, rule: `capture refused: ${code}` }]);
});

test("an open row keeps its trigger from passing", async () => {
	const source = changed(table, send, "| gmail-send | hub | open | open | open |");
	const trigger = "gmail-send";
	const waiting = {
		at: `${file}:${line(source, "| gmail-send |")}`,
		trigger,
		rule: "destination is still open",
	};
	expect(checkPrivacyDocument(source, policy)).toEqual({ problems: [], openDestinations: 1 });
	expect(reconcile(undefined, source)).toEqual([waiting, { trigger, rule: "no capture" }]);
	expect(reconcile(await record(trigger, attemptsOf(trigger)), source)).toEqual([
		waiting,
		undeclared(0),
	]);
});

test("an unsound document leaves the captures unread", () => {
	const source = changed(table, send, send.replace("hub", "canary"));
	expect(reconcilePrivacy(source, policy, [])).toEqual({
		problems: [
			{
				at: `${file}:${line(source, "| gmail-send")}`,
				trigger: "gmail-send",
				rule: "unknown caller",
			},
		],
		openDestinations: 0,
		reconciledTriggers: 0,
	});
});

test("a trigger needs a row under each family that discloses it", () => {
	expect(rules(table)).toEqual([]);
	expect(rules(table.replaceAll("\n", "\r\n"), policy.replaceAll("\n", "\r\n"))).toEqual([]);
	for (const [index, { triggers }] of privacyFamilies.entries())
		for (const trigger of triggers) {
			expect(rules(changed(table, `${rowOf(trigger, index)}\n`, ""))).toEqual([
				`${file}: ${trigger}: no row for "${familyName(index)}"`,
			]);
		}
});

test.each([
	{ cells: "canary | hub | gmail.googleapis.com | 443 | tcp", rule: "unknown trigger" },
	{
		cells: "gmail-send | canary | gmail.googleapis.com | 443 | tcp",
		rule: "gmail-send: unknown caller",
	},
	{ cells: "gmail-send | hub | a.example | 443", rule: "gmail-send: row needs six cells" },
	{
		cells: "gmail-send | hub | a.example | 443 | tcp | x",
		rule: "gmail-send: row needs six cells",
	},
	{
		cells: "gmail-send | hub | gmail.googleapis.com | 443 | tcp",
		rule: "gmail-send: repeated row",
	},
	...[
		"elsewhere.example | 443 | tcp",
		"www.googleapis.com | 443 | tcp",
		// Fine under another family.
		"slack.com | 443 | tcp",
		"*.slack.com | 443 | tcp",
		"127.0.0.1 | 11434 | tcp",
		"gmail.googleapis.com | 8443 | tcp",
		"gmail.googleapis.com | 443 | udp",
	].map((address) => ({
		cells: `gmail-send | hub | ${address}`,
		rule: "gmail-send: address is not listed for this family",
	})),
	...[
		"open | 443 | tcp",
		"open | open | tcp",
		"a.example | open | open",
		"A.example | 443 | tcp",
		"https://a.example | 443 | tcp",
		"a.example/path | 443 | tcp",
		"localhost | 443 | tcp",
		"10.0.0.1 | 443 | tcp",
		"*.example | 443 | tcp",
		"*.a.slack.com | 443 | tcp",
		"* | 443 | tcp",
		"a.example | 0 | tcp",
		"a.example | 0443 | tcp",
		"a.example | 65536 | tcp",
		"a.example | any | tcp",
		"a.example | 443 | https",
	].map((address) => ({
		cells: `gmail-send | hub | ${address}`,
		rule: "gmail-send: host, port and transport must name one address or all say open",
	})),
])("refuses the row $cells", ({ cells, rule }) => {
	const row = `${send} ${familyName(1)} |`;
	const source = changed(table, row, `${row}\n| ${cells} | ${familyName(1)} |`);
	expect(rules(source)).toEqual([`${file}:${line(table, send) + 1}: ${rule}`]);
});

test("reads every line up to the next blank one as a row, as the page shows it", () => {
	const last = `${line(table, "Text below the table.") - 1}`;
	for (const text of ["Text", ` ${send.slice(1)} ${familyName(1)}`, `a ${send} ${familyName(1)} |`])
		expect(rules(changed(table, "\n\nText below", `\n${text}\n\nText below`))).toContain(
			`${file}:${last}: row needs six cells`,
		);
	const end = policy.split("\n").length;
	expect(rules(table, `${policy.trimEnd()}\nUpdate host | Start | Version\n`)).toEqual([
		`PRIVACY.md:${end}: row is new or changed, so the triggers need a new look`,
	]);
});

test("an address has one row per caller and trigger, and an open one a row per family", () => {
	const account = "| gmail-preflight | hub | slack.com | 443 | tcp |";
	const gmail = "| gmail-preflight | hub | gmail.googleapis.com | 443 | tcp |";
	const at = `${file}:${line(table, gmail)}: gmail-preflight:`;
	expect(rules(changed(table, gmail, account))).toEqual([
		`${at} address is not listed for this family`,
		`${at} repeated row`,
	]);
	const open = "| gmail-preflight | hub | open | open | open |";
	expect(rules(changed(changed(table, gmail, open), account, open))).toEqual([]);
	const row = `${open} ${familyName(1)} |`;
	expect(rules(changed(table, `${gmail} ${familyName(1)} |`, `${row}\n${row}`))).toEqual([
		`${file}:${line(table, gmail) + 1}: gmail-preflight: repeated row`,
	]);
});

test("refuses a family that PRIVACY.md does not name or that does not disclose the trigger", () => {
	const row = `${send} ${familyName(1)} |`;
	const at = `${file}:${line(table, send)}: gmail-send:`;
	const missing = `${file}: gmail-send: no row for "${familyName(1)}"`;
	for (const [family, rule] of [
		["Update host", "family is not a row of PRIVACY.md"],
		[familyName(2), "family does not disclose this trigger"],
	])
		expect(rules(changed(table, row, `${send} ${family} |`))).toEqual([`${at} ${rule}`, missing]);
});

test("the page must show the one checked table and nothing beside it", () => {
	const header = "| Trigger | Caller | Host | Port | Transport | PRIVACY family |";
	const separator = "|---|---|---|---|---|---|";
	const malformed = [`${file}: table is missing, repeated or malformed`];
	for (const source of [
		changed(table, header, header.replace("Host", "Address")),
		changed(table, separator, "|---|---|---|---|---|"),
		changed(table, `${separator}\n`, ""),
		`${table}\n${header}\n${separator}\n`,
	])
		expect(rules(source)).toEqual(malformed);
	for (const text of ["```", "~~~", "<!-- hidden -->", "<table>", "</p>"])
		expect(rules(changed(table, "Text below the table.", text))).toEqual([
			`${file}: fences and HTML are refused`,
		]);
	for (const text of ["| Host |", "Host | Port"])
		expect(rules(changed(table, "Text below the table.", text))).toEqual([
			`${file}: only the one table may hold pipes`,
		]);
});

test("a changed, removed, repeated or added row of PRIVACY.md fails", () => {
	const fault = (index: number) =>
		`PRIVACY.md: "${familyName(index)}" is changed, removed or repeated`;
	for (const [index, { row }] of privacyFamilies.entries()) {
		const at = `PRIVACY.md:${line(policy, row)}: row is new or changed, so the triggers need a new look`;
		expect(rules(table, changed(policy, `${row}\n`, ""))).toEqual([fault(index)]);
		expect(rules(table, changed(policy, row, `${row}\n${row}`))).toEqual([fault(index)]);
		for (const cell of row.split("|").slice(1, -1))
			expect(rules(table, changed(policy, row, changed(row, cell, `${cell}and more `)))).toEqual([
				at,
				fault(index),
			]);
	}
	expect(rules(table, `${policy.trimEnd()}\n| Update host | Start | Version |\n`)).toEqual([
		`PRIVACY.md:${policy.split("\n").length}: row is new or changed, so the triggers need a new look`,
	]);
	expect(rules(table, policy.replace("| Destination |", "| Address |"))).toEqual([
		"PRIVACY.md: table of destinations is missing, repeated or malformed",
	]);
});

test("PRIVACY.md may hold nothing that hides its rows from a reader", () => {
	for (const [before, after] of [
		["<!--", "-->"],
		["```", "```"],
		["~~~", "~~~"],
		["<div hidden>", "</div>"],
		["  <DETAILS>", "</DETAILS>"],
		["Some text <details>", "Its end </details>"],
	])
		expect(rules(table, `${before}\n\n${policy}\n${after}\n`)).toEqual([
			"PRIVACY.md: fences and HTML are refused",
		]);
	expect(rules(table, `${policy}\nTool results inherit \`tool.<kind>\`.\n`)).toEqual([]);
});

test("the committed table names the hub's own request when Slack is connected", async () => {
	const committed = (name: string) =>
		readFileSync(new URL(`../../../${name}`, import.meta.url), "utf8");
	const trigger = "slack-connect";
	const destination = { ...declared, host: "slack.com" };
	const attempts = ["hub", "channel-slack"].map((caller) => ({ caller, destination }));
	const captures = [await record(trigger, attempts)];
	expect(reconcilePrivacy(committed(file), committed("PRIVACY.md"), captures)).toMatchObject({
		reconciledTriggers: 1,
	});
});

const commit = "0123456789abcdef0123456789abcdef01234567";
const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

test("reads a file of captures for the checked-out commit", () => {
	expect(readPrivacyCaptures(bytes({ version: 1, commit, captures: complete }), commit)).toEqual(
		complete,
	);
});

test.each([
	{ rule: "the file is not strict UTF-8 JSON", file: Buffer.from('{"canary":1,"canary":2}') },
	{ rule: "the file is not strict UTF-8 JSON", file: Buffer.from([0x22, 0xff, 0x22]) },
	{ rule: "expected exactly the fields version, commit, captures", file: bytes({ version: 1 }) },
	{ rule: "unsupported file version", file: bytes({ version: 2, commit, captures: [] }) },
	{
		rule: "the file's commit is not the checked-out commit",
		file: bytes({ version: 1, commit: "canary", captures: [] }),
	},
	{ rule: "captures must be a list", file: bytes({ version: 1, commit, captures: {} }) },
	...[{ trigger: "canary" }, { ...complete[0], canary: 1 }].map((capture) => ({
		rule: "row 2: expected exactly the fields trigger, observers, result",
		file: bytes({ version: 1, commit, captures: [complete[0], capture] }),
	})),
	...[{ trigger: 1 }, { observers: "canary" }, { result: { canary: 1 } }].map((change) => ({
		rule: "row 1: trigger and result must be text, and observers a list",
		file: bytes({ version: 1, commit, captures: [{ ...complete[0], ...change }] }),
	})),
])("refuses a file: $rule", ({ rule, file: source }) => {
	expect(() => readPrivacyCaptures(source, commit)).toThrow(new RegExp(`^${rule}$`));
});
