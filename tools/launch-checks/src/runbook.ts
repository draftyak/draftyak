import { parseStrict } from "../../../packages/protocol/src/jcs.ts";

export const runbookFile = "docs/runbook.md";
/** Runs the suites that runbook-suites.ts ties to the steps; the matrix names it. */
export const fakeCommand =
	"pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook:fake";
export const maxReportBytes: number = 16 * 1024;

export const targets = ["win32-x64", "darwin-arm64", "linux-x64"] as const;
const outcomes = ["fake-passed", "fake-failed", "real-machine-pending"] as const;
export type Target = (typeof targets)[number];
export type Outcome = (typeof outcomes)[number];

export interface RunbookStep {
	readonly step: number;
	readonly title: string;
	readonly kind: "retained" | "postponed" | "optional";
}

// A result names its step by number alone, so the numbers stay bound to these procedures.
export const runbookSteps: readonly RunbookStep[] = [
	{ step: 1, title: "Install and first-run recovery/PIN setup", kind: "retained" },
	{ step: 2, title: "Connect Gmail with the BYO client", kind: "retained" },
	{ step: 3, title: "Draft, edit, approve, undo and send", kind: "retained" },
	{
		step: 4,
		title: "Scheduled send, reply hold, missed window and cancellation",
		kind: "retained",
	},
	{ step: 5, title: "Calendar context and revoked secret address", kind: "postponed" },
	{ step: 6, title: "Disconnect, purge and read-only", kind: "retained" },
	{ step: 7, title: "Slack DM, threaded send, scheduling and uninstall", kind: "retained" },
	{ step: 8, title: "Optional sign-in status", kind: "optional" },
	{ step: 9, title: "Second-device pairing, confirmation, send and revocation", kind: "retained" },
	{ step: 10, title: "Local agent and client surfaces", kind: "postponed" },
	{ step: 11, title: "Remote clients, kill switch and pending session", kind: "postponed" },
	{ step: 12, title: "Recovery on another uninitialized machine", kind: "retained" },
	{ step: 13, title: "Real-phone SMS", kind: "postponed" },
	{ step: 14, title: "Python plugin", kind: "postponed" },
];
const platformSections = ["Windows 11 x64", "Apple-silicon macOS", "Ubuntu 24.04 x64"];
const list = "numbered list";
const parts = ["Prerequisites", "Estimate", list, "Expected", "On failure", "Cleanup"];
const matrixHeader =
	"| Step | Required fake/automated prerequisite | Current dry-run status | Real check that fakes cannot establish |";

export interface RunbookProblem {
	readonly rule: string;
	readonly line?: number;
	readonly step?: number;
}

/** Commands the matrix names for each retained step. */
type StepCommands = ReadonlyMap<number, readonly string[]>;

export interface RunbookDocument {
	readonly problems: readonly RunbookProblem[];
	readonly commands: StepCommands;
}

/** Script names by package name; the workspace root is "". */
export type PackageScripts = ReadonlyMap<string, ReadonlySet<string>>;

type Report = (rule: string, line?: number, step?: number) => void;

interface Line {
	readonly number: number;
	readonly text: string;
	/** The text with inline code blanked, since nothing in it is markup. */
	readonly plain: string;
}

interface Section {
	readonly heading: Line;
	readonly title: string;
	/** Everything up to the next heading of the same or a higher level, sub-headings included. */
	readonly body: readonly Line[];
}

// Fences, indented code, link definitions and HTML can keep a step off the rendered page, so the
// runbook does without them. A backtick left in the plain text opens code that spans lines.
const unsupportedMarkdown = /^(?: {4}| {0,3}\t| *~{3}| *\[[^\]]+\]:)|<[a-z/!?]|`/i;

// Only right behind its command: further along the line, the word can be about something else.
const unavailable = /^(?:,?(?: which)? is |, | \(| *\| *)unavailable\b/i;

// A sub-heading alone leaves the part or section above it empty.
function hasText(text: string): boolean {
	return /^(?! {0,3}#{1,6}\s).*\w/m.test(text);
}

function stepNamed(name: string | undefined): RunbookStep | undefined {
	return runbookSteps.find(({ step, title }) => name === `${step}. ${title}`);
}

function commandsIn({ text }: Line): { readonly command: string; readonly after: string }[] {
	return [...text.matchAll(/`(pnpm [^`]+)`([^`]*)/g)].map(([, command = "", after = ""]) => ({
		command,
		after,
	}));
}

// `pnpm [--filter <package> [--fail-if-no-match]] [run] <script> [arguments]`
function commandExists(command: string, scripts: PackageScripts): boolean {
	const match = /^pnpm (?:--filter (\S+) (?:--fail-if-no-match )?)?(?:run )?(\S+)(?: |$)/.exec(
		command,
	);
	return match?.[2] !== undefined && scripts.get(match[1] ?? "")?.has(match[2]) === true;
}

function checkCommands(lines: readonly Line[], scripts: PackageScripts, report: Report): void {
	for (const line of lines) {
		const named = commandsIn(line);
		if (named.length !== [...line.text.matchAll(/\bpnpm(?=\s|$)/g)].length)
			report("each pnpm command needs its own inline code", line.number);
		for (const { command, after } of named) {
			// Without `run`, pnpm's own `issues`, `docs` and other commands win over a package's script.
			if (/^pnpm --filter \S+ (?!(?:--fail-if-no-match )?run )/.test(command))
				report("pnpm command with a filter needs run before its script", line.number);
			else if (!commandExists(command, scripts) && !unavailable.test(after))
				report("pnpm command does not exist and is not marked unavailable", line.number);
		}
	}
}

function checkOrder(
	found: readonly { readonly name: string; readonly line: number }[],
	what: string,
	report: Report,
): void {
	let last = 0;
	for (const { name, line } of found) {
		const step = stepNamed(name)?.step;
		if (step === undefined) report(`${what} is not one of the 14 steps`, line);
		else if (step <= last) report(`${what} is repeated or out of order`, line, step);
		else last = step;
	}
	const seen = new Set(found.map(({ name }) => stepNamed(name)?.step));
	for (const { step } of runbookSteps)
		if (!seen.has(step)) report(`${what} is missing`, undefined, step);
}

const partStart = /\*\*(Prerequisites|Estimate|Expected|On failure|Cleanup):\*\*|^(\d+)\. /gm;

/** The marked parts of a step in the order of the text; each list item is a part of its own. */
function stepParts(
	text: string,
): { readonly name: string; readonly item: number; readonly content: string }[] {
	return [...text.matchAll(partStart)].map((match, index, all) => ({
		name: match[1] ?? list,
		item: Number(match[2]),
		content: text.slice(match.index + match[0].length, all[index + 1]?.index).trim(),
	}));
}

function checkStep({ heading, body }: Section, { step, kind }: RunbookStep, report: Report): void {
	const complain = (rule: string): void => report(rule, heading.number, step);
	const text = body.map(({ plain }) => plain).join("\n");
	const found = stepParts(text);
	if (kind !== "retained") {
		const mark = kind.toUpperCase();
		if (!new RegExp(`^\\s*\\*\\*${mark}\\.\\*\\* \\w`).test(text)) complain(`${mark} is missing`);
		if (found.length > 0) complain(`${kind} step cannot carry a procedure`);
		return;
	}
	if (/\*\*(?:POSTPONED|OPTIONAL)\.\*\*/.test(text))
		complain("retained step cannot be postponed or optional");
	const missing = parts.filter((part) => !found.some(({ name }) => name === part));
	for (const part of missing) complain(`${part} is missing`);
	for (const part of parts)
		if (found.some(({ name, content }) => name === part && !hasText(content)))
			complain(`${part} is empty`);
	const order = found
		.map(({ name }) => name)
		.filter((name, index, all) => name !== list || all[index - 1] !== list);
	if (missing.length === 0 && order.join() !== parts.join())
		complain(`parts must appear once each, in the order ${parts.join(", ")}`);
	if (found.filter(({ name }) => name === list).some(({ item }, index) => item !== index + 1))
		complain(`${list} must count up from 1`);
	const estimate = found.find(({ name }) => name === "Estimate");
	if (estimate && !/^\d+-\d+ minutes\b/.test(estimate.content))
		complain("Estimate needs a range in minutes");
}

function checkMatrix(lines: readonly Line[], report: Report): StepCommands {
	const commands = new Map<number, string[]>();
	const headers = lines.filter(({ text }) => text.trimEnd() === matrixHeader);
	const start = headers[0]?.number ?? 0;
	if (headers.length !== 1 || !/^\|(?: *-{3,} *\|){4} *$/.test(lines[start]?.text ?? "")) {
		report("step matrix is missing, repeated or malformed", headers.at(-1)?.number);
		return commands;
	}
	const end = lines.findIndex(({ number, text }) => number > start && !text.startsWith("|"));
	const rows = lines.slice(start + 1, end < 0 ? undefined : end).map((line) => ({
		line,
		cells: line.text
			.split("|")
			.slice(1, -1)
			.map((cell) => cell.trim()),
	}));
	checkOrder(
		rows.map(({ line, cells }) => ({ name: cells[0] ?? "", line: line.number })),
		"matrix row",
		report,
	);
	for (const { line, cells } of rows) {
		const [name, prerequisite = "", status = "", realCheck = ""] = cells;
		const entry = stepNamed(name);
		if (!entry) continue;
		const retained = entry.kind === "retained";
		// The document never records a result: that takes a report bound to its commit.
		const mark = retained ? "NOT RUN" : entry.kind.toUpperCase();
		if (status !== mark) report(`matrix status must be ${mark}`, line.number, entry.step);
		const others = [prerequisite, realCheck];
		if (cells.length !== 4 || !others.every((cell) => (retained ? /\w/.test(cell) : cell === "-")))
			report(
				`matrix row needs ${retained ? "a prerequisite and a real check" : '"-" for both checks'}`,
				line.number,
				entry.step,
			);
		if (retained)
			commands.set(
				entry.step,
				commandsIn(line).map(({ command }) => command),
			);
	}
	return commands;
}

function readLines(source: string): Line[] {
	return source.split(/\r\n|\r|\n/).map((text, index) => ({
		number: index + 1,
		text,
		plain: text.replace(/`[^`]+`/g, "code"),
	}));
}

function readSections(lines: readonly Line[]): Section[] {
	const headings = lines.flatMap((line) => {
		const [, marks, title = ""] = /^ {0,3}(#{1,6})(?:\s+(.*))?$/.exec(line.text) ?? [];
		return marks === undefined ? [] : [{ line, level: marks.length, title: title.trimEnd() }];
	});
	return headings.map(({ line, level, title }, index) => {
		const next = headings.slice(index + 1).find((other) => other.level <= level);
		const body = lines.slice(line.number, next ? next.line.number - 1 : undefined);
		return { heading: line, title, body };
	});
}

/** A step's paragraph as plain text, without its marked prerequisites, estimate, failure and cleanup. */
function instructions(paragraph: string): string[] {
	const [lead = ""] = paragraph.split(partStart, 1);
	const told = stepParts(paragraph).filter(({ name }) => name === list || name === "Expected");
	return [lead.trim(), ...told.map(({ content }) => content)]
		.filter(Boolean)
		.map((text) => text.replace(/\*\*|`/g, "").replace(/\s+/g, " "));
}

/**
 * What each retained step of a sound document tells the owner to do and to expect: its list items,
 * its expectation and every paragraph of its own, wherever that stands in the step.
 */
export function runbookProcedures(source: string): ReadonlyMap<number, readonly string[]> {
	const procedures = new Map<number, readonly string[]>();
	for (const { title, body } of readSections(readLines(source))) {
		const entry = stepNamed(title);
		if (entry?.kind !== "retained") continue;
		const text = body.map((line) => line.text).join("\n");
		procedures.set(entry.step, text.split(/\n\s*\n/).flatMap(instructions));
	}
	return procedures;
}

/** Checks the document's structure only: nothing here walks a step or accepts a result. */
export function checkRunbookDocument(source: string, scripts: PackageScripts): RunbookDocument {
	const problems: RunbookProblem[] = [];
	const report: Report = (rule, line, step) => {
		problems.push({
			rule,
			...(line === undefined ? {} : { line }),
			...(step === undefined ? {} : { step }),
		});
	};
	const lines = readLines(source);
	for (const { number, plain } of lines)
		if (unsupportedMarkdown.test(plain))
			report(
				"fences, HTML, link definitions, indented code and open inline code are refused",
				number,
			);
	const sections = readSections(lines);
	checkCommands(lines, scripts, report);
	checkOrder(
		sections
			.filter(({ title }) => /^\d/.test(title))
			.map(({ heading, title }) => ({
				name: heading.text.startsWith("## ") ? title : "",
				line: heading.number,
			})),
		"step heading",
		report,
	);
	for (const section of sections) {
		const entry = stepNamed(section.title);
		if (entry) checkStep(section, entry, report);
	}
	for (const platform of platformSections) {
		const found = sections.filter(({ title }) => title === platform);
		if (found.length !== 1 || !found[0]?.body.some(({ plain }) => hasText(plain)))
			report(`${platform} section is missing, repeated or empty`, found.at(-1)?.heading.number);
	}
	const commands = checkMatrix(lines, report);
	return { problems: problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)), commands };
}

/** A refused report: the row, its step and the broken rule, never the report's own text. */
export class RunbookReportError extends Error {
	override name = "RunbookReportError";

	constructor(rule: string, row?: number, step?: number) {
		const place = [row && `row ${row}`, step && `step ${step}`].filter(Boolean).join(", ");
		super(place ? `${place}: ${rule}` : rule);
	}
}

export interface RunbookSource {
	/** The checked-out commit. */
	readonly commit: string;
	readonly commands: StepCommands;
	readonly scripts: PackageScripts;
	/** Steps with a clause that no suite proves, so their suites alone can't pass them. */
	readonly unproved: ReadonlySet<number>;
}

export interface RunbookResult {
	readonly step: number;
	/** The release target the row speaks for. */
	readonly target: Target;
	/** Where the command ran. */
	readonly platform: Target;
	readonly command: string;
	readonly outcome: Outcome;
}

export function fields<K extends string>(
	value: unknown,
	keys: readonly K[],
	row?: number,
): Readonly<Record<K, unknown>> {
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		Object.keys(value).length !== keys.length ||
		!keys.every((key) => Object.hasOwn(value, key))
	)
		throw new RunbookReportError(`expected exactly the fields ${keys.join(", ")}`, row);
	return value as Record<K, unknown>;
}

function readResult(value: unknown, row: number, source: RunbookSource): RunbookResult {
	const given = fields(value, ["step", "target", "platform", "command", "outcome"], row);
	const entry = runbookSteps.find(({ step }) => step === given.step);
	if (!entry) throw new RunbookReportError("unknown step", row);
	const refuse = (rule: string): never => {
		throw new RunbookReportError(rule, row, entry.step);
	};
	if (entry.kind !== "retained") return refuse(`${entry.kind} step takes no result`);
	const command = source.commands.get(entry.step)?.find((name) => name === given.command);
	if (command === undefined) return refuse("the runbook's matrix names no such command");
	if (!commandExists(command, source.scripts))
		return refuse("the command does not exist at this commit");
	if (command === fakeCommand && given.outcome === "fake-passed" && source.unproved.has(entry.step))
		return refuse("a clause of this step has no suite yet, so its suites can't pass it");
	return {
		step: entry.step,
		target: targets.find((name) => name === given.target) ?? refuse("unknown target"),
		platform: targets.find((name) => name === given.platform) ?? refuse("unknown platform"),
		command,
		outcome: outcomes.find((name) => name === given.outcome) ?? refuse("unknown outcome"),
	};
}

/** Reads a version 1 report of fake walkthroughs. It cannot tell whether a command really ran. */
export function readRunbookReport(report: Uint8Array, source: RunbookSource): RunbookResult[] {
	if (report.byteLength > maxReportBytes)
		throw new RunbookReportError(`the report is over ${maxReportBytes} bytes`);
	let parsed: unknown;
	try {
		parsed = parseStrict(report);
	} catch {
		// The parser's own message can repeat a member name.
		throw new RunbookReportError("the report is not strict UTF-8 JSON");
	}
	const { version, commit, results } = fields(parsed, ["version", "commit", "results"]);
	if (version !== 1) throw new RunbookReportError("unsupported report version");
	if (commit !== source.commit)
		throw new RunbookReportError("the report's commit is not the checked-out commit");
	if (!Array.isArray(results)) throw new RunbookReportError("results must be a list");
	const seen = new Set<string>();
	return results.map((value, index) => {
		const result = readResult(value, index + 1, source);
		const key = `${result.step} ${result.target}`;
		if (seen.has(key))
			throw new RunbookReportError("repeated result for this target", index + 1, result.step);
		seen.add(key);
		return result;
	});
}

export interface RunbookCoverage {
	/** Steps whose fake walkthrough passed on the target itself. */
	readonly fakePassed: Readonly<Record<Target, readonly number[]>>;
	/** Every other retained step, with the targets it is still open on. */
	readonly open: readonly {
		readonly step: number;
		readonly rule: string;
		readonly targets: readonly Target[];
	}[];
	readonly postponedSteps: readonly number[];
	readonly optionalStep: 8;
	/** A fake walkthrough never stands in for the installed release. */
	readonly installedCandidateChecks: "required";
}

const passed = "passed";

function state(result: RunbookResult | undefined): string {
	if (!result) return "no result";
	if (result.outcome === "fake-failed") return "fake walkthrough failed";
	if (result.outcome === "real-machine-pending") return "waits for a real machine";
	return result.platform === result.target ? passed : "passed on another platform only";
}

export function runbookCoverage(results: readonly RunbookResult[]): RunbookCoverage {
	const steps = (kind: RunbookStep["kind"]): number[] =>
		runbookSteps.filter((entry) => entry.kind === kind).map(({ step }) => step);
	const on = (step: number, target: Target): string =>
		state(results.find((result) => result.step === step && result.target === target));
	const passedOn = (target: Target): number[] =>
		steps("retained").filter((step) => on(step, target) === passed);
	return {
		fakePassed: {
			"win32-x64": passedOn("win32-x64"),
			"darwin-arm64": passedOn("darwin-arm64"),
			"linux-x64": passedOn("linux-x64"),
		},
		open: steps("retained").flatMap((step) =>
			[...Map.groupBy(targets, (target) => on(step, target))]
				.filter(([rule]) => rule !== passed)
				.map(([rule, open]) => ({ step, rule, targets: open })),
		),
		postponedSteps: steps("postponed"),
		optionalStep: 8,
		installedCandidateChecks: "required",
	};
}
