import {
	type Caller,
	type Destination,
	type ObserverDescriptor,
	RecorderError,
	type RecorderResult,
	readResult,
} from "@draftyak/egress-recorder";
import { parseStrict } from "../../../packages/protocol/src/jcs.ts";
import { fields, RunbookReportError as ReportError } from "./runbook.ts";

export const privacyFile = "PRIVACY.md";
export const privacyTableFile = "docs/launch/privacy-check.md";
export const maxCaptureBytes: number = 4 * 1024 * 1024;
/** The recorder watches components so far, so no result here speaks for an installed release. */
export const privacyEvidence = "component only, not release evidence";

export interface PrivacyFamily {
	/** The row of PRIVACY.md, word for word: a new wording has to be held against the triggers again. */
	readonly row: string;
	/** What makes this traffic. Each needs a row of its own in the table, and a capture. */
	readonly triggers: readonly string[];
	/** Who has to be watched during each of these triggers, besides the hub. */
	readonly plugins: readonly string[];
	/** The addresses allowed under the row, as the table writes them: a new one is held against it first. */
	readonly addresses: readonly string[];
}

const localModels = [
	"127.0.0.1 | 11434 | tcp",
	"127.0.0.1 | 1234 | tcp",
	"127.0.0.1 | 8080 | tcp",
	"127.0.0.1 | 9931 | tcp",
	"127.0.0.1 | 8000 | tcp",
];
export const privacyFamilies: readonly PrivacyFamily[] = [
	{
		row: "| Account provider's authorization and token hosts | Connecting, refreshing or revoking an account | The required authorization exchange, scopes and credentials for that provider; no shared Google client ID is bundled |",
		triggers: [
			"gmail-connect",
			"gmail-refresh",
			"gmail-preflight",
			"gmail-disconnect",
			"slack-disconnect",
		],
		plugins: ["channel-gmail", "channel-slack"],
		addresses: ["slack.com | 443 | tcp"],
	},
	{
		row: "| Gmail account's provider hosts | Sync, user actions, draft-related account reads, send pre-flight and claim-time checks, and an approved send | Account-scoped API requests; an approved send's recipients and exact content; other requests receive their requested operation and identifiers |",
		triggers: [
			"gmail-first-sync",
			"gmail-later-sync",
			"gmail-user-action",
			"gmail-draft-read",
			"gmail-preflight",
			"gmail-claim-check",
			"gmail-send",
			"gmail-uncertain-send",
		],
		plugins: ["channel-gmail"],
		addresses: ["gmail.googleapis.com | 443 | tcp"],
	},
	{
		row: "| Slack account's API and Socket Mode hosts | Connecting the owner's internal app, sync, user actions, reply checks and an approved send | Account/workspace-scoped requests and identifiers; the approved message when sending; scheduling stays in the hub |",
		triggers: [
			"slack-connect",
			"slack-first-sync",
			"slack-later-sync",
			"slack-user-action",
			"slack-preflight",
			"slack-claim-check",
			"slack-send",
			"slack-uncertain-send",
		],
		plugins: ["channel-slack"],
		addresses: ["slack.com | 443 | tcp", "*.slack.com | 443 | tcp"],
	},
	{
		row: "| Chosen AI provider or local model host | A requested draft, enabled auto-draft or model setup probe | Consented draft context; a probe receives only what its setup disclosure states |",
		triggers: [
			"anthropic-probe",
			"anthropic-draft",
			"openai-probe",
			"openai-draft",
			"local-model-draft",
			"auto-draft",
		],
		plugins: ["ai-messages-api", "ai-responses-api", "ai-chat-completions"],
		addresses: ["api.anthropic.com | 443 | tcp", "api.openai.com | 443 | tcp", ...localModels],
	},
	{
		row: "| Configured local AI probe address | Model discovery or setup initiated by the owner | Discovery/probe request; no inbox content |",
		triggers: ["local-model-probe"],
		plugins: ["ai-chat-completions"],
		addresses: localModels,
	},
];
export const privacyTriggers: readonly string[] = [
	...new Set(privacyFamilies.flatMap(({ triggers }) => triggers)),
];
const callers = ["hub", ...new Set(privacyFamilies.flatMap(({ plugins }) => plugins))];
/** A fence, a comment or a tag: behind one, a reader of the rendered file can miss a checked row. */
const hidingMarkup = /^\s*(?:`{3}|~{3})|<[a-z/!?]/im;

export interface PrivacyProblem {
	/** The file, with its line where one line is to blame. */
	readonly at?: string;
	readonly trigger?: string;
	readonly rule: string;
}

interface Declared {
	readonly at: string;
	readonly trigger: string;
	readonly caller: string;
	/** Undefined while the row says open. */
	readonly destination: Destination | undefined;
}

export interface PrivacyDocument {
	readonly problems: readonly PrivacyProblem[];
	/** Rows whose destination is not settled yet. */
	readonly openDestinations: number;
}

export interface PrivacyCapture {
	readonly trigger: string;
	/** Everything that watched the run. The result must name these observers and no other. */
	readonly observers: readonly ObserverDescriptor[];
	/** What the recorder's finish() returned. */
	readonly result: string;
}

export interface PrivacyReconciliation extends PrivacyDocument {
	readonly reconciledTriggers: number;
}

function familyName({ row }: PrivacyFamily): string {
	return row.split("|")[1]?.trim() ?? "";
}

interface TableRow {
	readonly at: string;
	readonly text: string;
	readonly cells: readonly string[];
}

/**
 * The rows below a header that the file holds once, or undefined. Up to the next blank line, the
 * page shows every line as a row, with or without its outer pipes.
 */
function tableRows(file: string, source: string, header: string): TableRow[] | undefined {
	const lines = source.split(/\r\n|\r|\n/).map((line) => line.trimEnd());
	const start = lines.indexOf(header);
	const separator = `\\|(?: *-{3,} *\\|){${header.split("|").length - 2}}`;
	if (
		start < 0 ||
		lines.lastIndexOf(header) !== start ||
		!new RegExp(`^${separator}$`).test(lines[start + 1] ?? "")
	)
		return undefined;
	const end = lines.indexOf("", start);
	return lines.slice(start + 2, end < 0 ? undefined : end).map((text, index) => ({
		at: `${file}:${start + 3 + index}`,
		text,
		cells: /^\|.*\|$/.test(text)
			? text
					.split("|")
					.slice(1, -1)
					.map((cell) => cell.trim())
			: [],
	}));
}

function policyProblems(policy: string): PrivacyProblem[] {
	const header = "| Destination | Trigger | Information received |";
	const rows = tableRows(privacyFile, policy, header);
	if (!rows)
		return [{ at: privacyFile, rule: "table of destinations is missing, repeated or malformed" }];
	const known = privacyFamilies.map(({ row }) => row);
	return [
		...rows
			.filter(({ text }) => !known.includes(text))
			.map(({ at }) => ({ at, rule: "row is new or changed, so the triggers need a new look" })),
		...privacyFamilies
			.filter(({ row }) => rows.filter(({ text }) => text === row).length !== 1)
			.map((family) => ({
				at: privacyFile,
				rule: `"${familyName(family)}" is changed, removed or repeated`,
			})),
	];
}

/** One exact address or Slack's socket hosts; undefined for anything else. */
function readDestination(host: string, port: string, transport: string): Destination | undefined {
	if (
		!/^(?:127\.0\.0\.1|\*\.slack\.com|(?:[a-z0-9-]+\.)+[a-z]{2,})$/.test(host) ||
		!/^[1-9]\d{0,4}$/.test(port) ||
		Number(port) > 65_535 ||
		(transport !== "tcp" && transport !== "udp")
	)
		return undefined;
	return { host, port: Number(port), transport };
}

function readDocument(
	table: string,
	policy: string,
): { problems: PrivacyProblem[]; declared: Declared[] } {
	const problems = policyProblems(policy);
	// This placeholder is the only text in PRIVACY.md that looks like a tag.
	if (hidingMarkup.test(policy.replaceAll("`tool.<kind>`", "")))
		problems.push({ at: privacyFile, rule: "fences and HTML are refused" });
	const declared: Declared[] = [];
	const header = "| Trigger | Caller | Host | Port | Transport | PRIVACY family |";
	const rows = tableRows(privacyTableFile, table, header);
	if (!rows) {
		problems.push({ at: privacyTableFile, rule: "table is missing, repeated or malformed" });
		return { problems, declared };
	}
	// The rendered page must show the checked rows, and no others.
	if (hidingMarkup.test(table))
		problems.push({ at: privacyTableFile, rule: "fences and HTML are refused" });
	if (table.split(/[\r\n]+/).filter((line) => line.includes("|")).length !== rows.length + 2)
		problems.push({ at: privacyTableFile, rule: "only the one table may hold pipes" });
	const used = new Set<string>();
	const seen = new Set<string>();
	for (const { at, cells } of rows) {
		const [trigger = "", caller = "", host = "", port = "", transport = "", name = ""] = cells;
		const family = privacyFamilies.find((entry) => familyName(entry) === name);
		const known = privacyTriggers.includes(trigger);
		const complain = (rule: string): void => {
			problems.push({ at, ...(known ? { trigger } : {}), rule });
		};
		if (cells.length !== 6) {
			complain("row needs six cells");
			continue;
		}
		const open = [host, port, transport].every((cell) => cell === "open");
		const destination = open ? undefined : readDestination(host, port, transport);
		if (!known) complain("unknown trigger");
		if (!callers.includes(caller)) complain("unknown caller");
		if (!family) complain("family is not a row of PRIVACY.md");
		else if (known && !family.triggers.includes(trigger))
			complain("family does not disclose this trigger");
		else if (destination && !family.addresses.includes(`${host} | ${port} | ${transport}`))
			complain("address is not listed for this family");
		if (open || destination) declared.push({ at, trigger, caller, destination });
		else complain("host, port and transport must name one address or all say open");
		// An address has one disclosure per trigger. Open rows can still wait for one in each family.
		const key = cells.slice(0, open ? 6 : 5).join(" ");
		if (seen.has(key)) complain("repeated row");
		seen.add(key);
		used.add(`${trigger} ${name}`);
	}
	for (const family of privacyFamilies)
		for (const trigger of family.triggers)
			if (!used.has(`${trigger} ${familyName(family)}`))
				problems.push({
					at: privacyTableFile,
					trigger,
					rule: `no row for "${familyName(family)}"`,
				});
	return { problems, declared };
}

/** Checks the table and the rows of PRIVACY.md that it rests on. It says nothing about traffic. */
export function checkPrivacyDocument(table: string, policy: string): PrivacyDocument {
	const { problems, declared } = readDocument(table, policy);
	return { problems, openDestinations: declared.filter((row) => !row.destination).length };
}

/** The hub or a plugin by its name in the table, never one kind under the other's name. */
function isCaller({ kind, instanceId }: Caller, name: string): boolean {
	return instanceId === name && (kind === "hub") === (name === "hub");
}

/** Who has to be watched during a trigger, whatever its capture says. */
function requiredCallers(trigger: string): readonly string[] {
	const families = privacyFamilies.filter(({ triggers }) => triggers.includes(trigger));
	return ["hub", ...new Set(families.flatMap(({ plugins }) => plugins))];
}

function declares(row: Declared, caller: Caller, attempt: Destination): boolean {
	const { host, port, transport } = row.destination ?? {};
	return (
		isCaller(caller, row.caller) &&
		port === attempt.port &&
		transport === attempt.transport &&
		(host === attempt.host ||
			(host?.startsWith("*.") === true && attempt.host.endsWith(host.slice(1))))
	);
}

/** Holds one capture against the rows of its trigger. */
function captureProblems(capture: PrivacyCapture, rows: readonly Declared[]): PrivacyProblem[] {
	const { trigger, observers } = capture;
	let result: RecorderResult;
	try {
		result = readResult(capture.result, { scope: "component", observers, canary: true });
	} catch (error) {
		if (!(error instanceof RecorderError)) throw error;
		return [{ trigger, rule: `capture refused: ${error.code}` }];
	}
	const problems: PrivacyProblem[] = requiredCallers(trigger)
		.filter((name) => !result.observers.some(({ caller }) => isCaller(caller, name)))
		.map((name) => ({ trigger, rule: `capture does not watch ${name}` }));
	if (result.attempts.length === 0)
		return [...problems, { trigger, rule: "capture holds no attempt" }];
	const matched = new Set<Declared>();
	for (const attempt of result.attempts) {
		const caller = result.observers.find(({ id }) => id === attempt.observerId)?.caller;
		const own = rows.filter((row) => caller && declares(row, caller, attempt.destination));
		for (const row of own) matched.add(row);
		if (own.length === 0)
			problems.push({
				trigger,
				rule: `attempt with sequence ${attempt.sequence} (${attempt.outcome}) has an undeclared caller or destination`,
			});
	}
	for (const row of rows)
		if (row.destination && !matched.has(row))
			problems.push({ at: row.at, trigger, rule: "declared but never attempted" });
	return problems;
}

/**
 * Holds one capture per trigger against the table. Every attempt counts, refused and failed ones
 * included, and an unsound table or PRIVACY.md leaves the captures unread.
 */
export function reconcilePrivacy(
	table: string,
	policy: string,
	captures: readonly PrivacyCapture[],
): PrivacyReconciliation {
	const document = checkPrivacyDocument(table, policy);
	if (document.problems.length > 0) return { ...document, reconciledTriggers: 0 };
	const { declared } = readDocument(table, policy);
	const problems: PrivacyProblem[] = [];
	let reconciledTriggers = 0;
	for (const trigger of privacyTriggers) {
		const rows = declared.filter((row) => row.trigger === trigger);
		const [capture, second] = captures.filter((entry) => entry.trigger === trigger);
		const found: PrivacyProblem[] = rows
			.filter((row) => !row.destination)
			.map(({ at }) => ({ at, trigger, rule: "destination is still open" }));
		if (!capture) found.push({ trigger, rule: "no capture" });
		else if (second) found.push({ trigger, rule: "more than one capture" });
		else found.push(...captureProblems(capture, rows));
		if (found.length === 0) reconciledTriggers++;
		problems.push(...found);
	}
	for (const [index, { trigger }] of captures.entries())
		if (!privacyTriggers.includes(trigger))
			problems.push({ rule: `capture ${index + 1} has an unknown trigger` });
	return { ...document, problems, reconciledTriggers };
}

/** Reads a version 1 file of captures. The recorder's own reader judges each result later. */
export function readPrivacyCaptures(file: Uint8Array, checkedOut: string): PrivacyCapture[] {
	let parsed: unknown;
	try {
		parsed = parseStrict(file);
	} catch {
		// The parser's own message can repeat a member name.
		throw new ReportError("the file is not strict UTF-8 JSON");
	}
	const { version, commit, captures } = fields(parsed, ["version", "commit", "captures"]);
	if (version !== 1) throw new ReportError("unsupported file version");
	if (commit !== checkedOut)
		throw new ReportError("the file's commit is not the checked-out commit");
	if (!Array.isArray(captures)) throw new ReportError("captures must be a list");
	return captures.map((value, index) => {
		const { trigger, observers, result } = fields(
			value,
			["trigger", "observers", "result"],
			index + 1,
		);
		if (typeof trigger !== "string" || typeof result !== "string" || !Array.isArray(observers))
			throw new ReportError("trigger and result must be text, and observers a list", index + 1);
		return { trigger, observers, result };
	});
}
