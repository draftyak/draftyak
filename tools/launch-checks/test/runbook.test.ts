import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
	checkRunbookDocument,
	fakeCommand,
	maxReportBytes,
	type PackageScripts,
	RunbookReportError,
	type RunbookSource,
	readRunbookReport,
	runbookCoverage,
	runbookProcedures,
	runbookSteps,
} from "../src/runbook.ts";

const sound = readFileSync(new URL("./fixtures/runbook/sound.md", import.meta.url), "utf8");
const lines = sound.split("\n");
const scripts: PackageScripts = new Map([
	["", new Set(["demo", "pair"])],
	["@draftyak/launch-checks", new Set(["runbook", "issues"])],
]);
const retained = runbookSteps.filter(({ kind }) => kind === "retained").map(({ step }) => step);
const targets = ["win32-x64", "darwin-arm64", "linux-x64"];

/** The command that the sound runbook's matrix names for a retained step. */
function commandFor(step: number): string {
	return step === 9 ? "pnpm pair" : "pnpm demo";
}

/** Changes one piece of the sound runbook, or of one step's section in it. */
function changed(from: string | RegExp, to: string, step?: number): string {
	const start = step === undefined ? 0 : sound.indexOf(`\n## ${step}. `);
	const end = step === undefined ? sound.length : sound.indexOf("\n## ", start + 1);
	const part = sound.slice(start, end);
	const next = part.replace(from, () => to);
	if (start < 0 || next === part) throw new Error("the change does not apply to the fixture");
	return sound.slice(0, start) + next + sound.slice(end);
}

function rules(source: string): string[] {
	return checkRunbookDocument(source, scripts).problems.map(({ rule, step }) =>
		step === undefined ? rule : `step ${step}: ${rule}`,
	);
}

function heading(step: number): string {
	return `## ${step}. ${runbookSteps.find((entry) => entry.step === step)?.title}`;
}

function matrixRow(step: number): string {
	return lines.find((line) => line.startsWith(`| ${step}. `)) ?? "";
}

test("accepts a sound runbook and reads the commands of its matrix", () => {
	const commands = new Map(retained.map((step) => [step, [commandFor(step)]]));
	expect(checkRunbookDocument(sound, scripts)).toEqual({ problems: [], commands });
	expect(rules(sound.replaceAll("\n", "\r\n"))).toEqual([]);
});

test.each(retained)("step %i needs every part of its procedure", (step) => {
	const patterns: Readonly<Record<string, RegExp>> = {
		Prerequisites: /\*\*Prerequisites:\*\*.*\n/,
		Estimate: /\*\*Estimate:\*\*.*\n/,
		"numbered list": /1\. Prepare.*\n2\. Observe.*\n/,
		Expected: /\*\*Expected:\*\*.*\n/,
		"On failure": /\*\*On failure:\*\*.*\n/,
		Cleanup: /\*\*Cleanup:\*\*.*\n/,
	};
	for (const [part, pattern] of Object.entries(patterns))
		expect(rules(changed(pattern, "", step))).toEqual([`step ${step}: ${part} is missing`]);
});

test.each([
	{ part: "Prerequisites", text: "**Prerequisites:** a synthetic installation." },
	{ part: "Estimate", text: "**Estimate:** 7-12 minutes." },
	{ part: "numbered list", text: "1. Prepare the synthetic input.", left: "1. " },
	{
		part: "Expected",
		text: "**Expected:** the synthetic result appears.",
		left: "**Expected:** -",
	},
	{ part: "On failure", text: "**On failure:** stop the test hub." },
	{ part: "Cleanup", text: "**Cleanup:** remove the synthetic input." },
])("refuses an empty $part", ({ part, text, left = `**${part}:**` }) => {
	expect(rules(changed(text, left, 7))).toContain(`step 7: ${part} is empty`);
});

test.each([
	{
		name: "swapped",
		from: /\*\*Expected:.*\n\*\*On failure:.*\n/,
		to: "**On failure:** stop.\n**Expected:** done.\n",
	},
	{ name: "repeated", from: "**Cleanup:**", to: "**Cleanup:** nothing. **Cleanup:**" },
	{ name: "interrupted", from: "2. Observe", to: "**Estimate:** 1-2 minutes.\n2. Observe" },
])("refuses $name parts", ({ from, to }) => {
	expect(rules(changed(from, to, 9))).toEqual([
		"step 9: parts must appear once each, in the order Prerequisites, Estimate, numbered list, Expected, On failure, Cleanup",
	]);
});

test.each([
	{ from: "1. Prepare", to: "2. Prepare" },
	{ from: "2. Observe", to: "1. Observe" },
	{ from: "2. Observe", to: "3. Observe" },
])("refuses a list numbered with $to", ({ from, to }) => {
	expect(rules(changed(from, to, 12))).toEqual(["step 12: numbered list must count up from 1"]);
});

test.each(["about an hour", "45 minutes", "1-2 hours"])("refuses the estimate %s", (estimate) => {
	expect(rules(changed("3-8 minutes", estimate, 3))).toEqual([
		"step 3: Estimate needs a range in minutes",
	]);
});

test("refuses renumbered, renamed, missing, repeated, reordered and unknown step headings", () => {
	const unknown = "step heading is not one of the 14 steps";
	const outOfOrder = "step 13: step heading is repeated or out of order";
	const missing = "step 13: step heading is missing";
	for (const title of ["## 12. Real-phone SMS", "## 13. Phone SMS"])
		expect(rules(changed(heading(13), title))).toEqual([missing, unknown]);
	// Below its level, the heading and its text belong to step 12.
	expect(rules(changed(heading(13), "### 13. Real-phone SMS"))).toEqual([
		missing,
		"step 12: retained step cannot be postponed or optional",
		unknown,
	]);
	expect(rules(changed(`${heading(14)}\n`, ""))).toEqual(["step 14: step heading is missing"]);
	expect(rules(changed(heading(14), `${heading(13)}\n\n${heading(14)}`))).toContain(outOfOrder);
	const swapped = changed(heading(13), "## swap").replace(heading(14), heading(13));
	expect(rules(swapped.replace("## swap", heading(14)))).toEqual([outOfOrder]);
	expect(rules(`${sound}\n## 15. Another step\n`)).toEqual([unknown]);
});

test.each(runbookSteps.filter(({ kind }) => kind !== "retained"))(
	"step $step stays $kind, with a reason and without a procedure",
	({ step, kind }) => {
		const mark = kind.toUpperCase();
		const missing = [`step ${step}: ${mark} is missing`];
		expect(rules(changed(/\*\*[A-Z]+\.\*\* /, "", step))).toEqual(missing);
		expect(rules(changed(/\*\*[A-Z]+\.\*\*.*\n/, `**${mark}.**\n`, step))).toEqual(missing);
		for (const above of ["", "### Procedure\n\n"])
			expect(
				rules(changed(`**${mark}.**`, `**${mark}.** Later.\n\n${above}1. Run it:`, step)),
			).toEqual([`step ${step}: ${kind} step cannot carry a procedure`]);
	},
);

test.each(["POSTPONED", "OPTIONAL"])("a retained step cannot be marked %s", (mark) => {
	for (const above of ["", "### Status\n\n"])
		expect(rules(changed(/$/, `\n${above}**${mark}.** Later.\n`, 6))).toEqual([
			"step 6: retained step cannot be postponed or optional",
		]);
});

test("a sub-heading stays within its step, but fills no part of it", () => {
	expect(rules(changed("**Expected:**", "### Result\n\n**Expected:**", 4))).toEqual([]);
	expect(rules(changed("the synthetic result", "#general", 4))).toEqual([]);
	const cleanup = "**Cleanup:** remove the synthetic input.";
	expect(rules(changed(cleanup, "**Cleanup:**\n\n### Notes", 4))).toEqual([
		"step 4: Cleanup is empty",
	]);
});

test.each(["Windows 11 x64", "Apple-silicon macOS", "Ubuntu 24.04 x64"])(
	"needs one %s section with text",
	(platform) => {
		const section = `### ${platform}\n\nOwner observation pending.\n`;
		const empty = `### ${platform}\n`;
		for (const other of ["", empty, `${empty}\n#### Notes\n`, section + section])
			expect(rules(changed(section, other))).toEqual([
				`${platform} section is missing, repeated or empty`,
			]);
	},
);

test("refuses a matrix that is missing, repeated or malformed", () => {
	const start = lines.findIndex((line) => line.startsWith("| Step |"));
	const matrix = lines.slice(start).join("\n");
	for (const source of [
		changed("| Step |", "| Item |"),
		changed("|---|---|---|---|\n", ""),
		`${sound}\n${matrix}`,
	])
		expect(rules(source)).toEqual(["step matrix is missing, repeated or malformed"]);
});

test("refuses a matrix that does not list the 14 steps in order", () => {
	const missing = "step 3: matrix row is missing";
	expect(rules(changed(`${matrixRow(3)}\n`, ""))).toEqual([missing]);
	expect(rules(changed("| 3. Draft", "| 4. Draft"))).toEqual([
		missing,
		"matrix row is not one of the 14 steps",
	]);
	expect(rules(changed(matrixRow(4), `${matrixRow(3)}\n${matrixRow(4)}`))).toEqual([
		"step 3: matrix row is repeated or out of order",
	]);
});

test.each([
	{ step: 3, from: "NOT RUN", to: "POSTPONED", rule: "matrix status must be NOT RUN" },
	{ step: 3, from: "NOT RUN", to: "PASS", rule: "matrix status must be NOT RUN" },
	{ step: 5, from: "POSTPONED", to: "NOT RUN", rule: "matrix status must be POSTPONED" },
	{ step: 8, from: "OPTIONAL", to: "NOT RUN", rule: "matrix status must be OPTIONAL" },
	{
		step: 3,
		from: "An installed run",
		to: "-",
		rule: "matrix row needs a prerequisite and a real check",
	},
	{
		step: 3,
		from: "`pnpm demo`",
		to: "",
		rule: "matrix row needs a prerequisite and a real check",
	},
	{
		step: 3,
		from: "| An installed run |",
		to: "| An installed run | A fifth cell |",
		rule: "matrix row needs a prerequisite and a real check",
	},
	{ step: 5, from: "| - |", to: "| A check |", rule: 'matrix row needs "-" for both checks' },
	{ step: 5, from: "| - |", to: "|", rule: 'matrix row needs "-" for both checks' },
])("matrix row $step cannot say $to for $from", ({ step, from, to, rule }) => {
	const row = matrixRow(step);
	expect(rules(changed(row, row.replace(from, to)))).toContain(`step ${step}: ${rule}`);
});

test.each([
	"`pnpm demos`",
	"`pnpm run demos`",
	"`pnpm --filter @draftyak/launch-checks run demo`",
	"`pnpm --filter @draftyak/other --fail-if-no-match run runbook`",
	"`pnpm verify:m11` and `pnpm demo`, which is unavailable, both",
	"`pnpm demo` is unavailable and `pnpm verify:m11`",
	"`pnpm verify:m11`, unless the model is unavailable,",
	"| `pnpm verify:m11` | Available, also while the network is unavailable | It",
])("refuses the unmarked missing command in %s", (text) => {
	expect(rules(changed("`pnpm demo`", text))).toEqual([
		"pnpm command does not exist and is not marked unavailable",
	]);
});

test.each([
	"`pnpm --filter @draftyak/launch-checks runbook`",
	"`pnpm --filter @draftyak/launch-checks --fail-if-no-match issues`",
	"`pnpm --filter @draftyak/launch-checks docs`, unavailable for now,",
])("refuses %s, whose filter needs run", (text) => {
	expect(rules(changed("`pnpm demo`", text))).toEqual([
		"pnpm command with a filter needs run before its script",
	]);
});

test.each(["pnpm demo", "`cd hub && pnpm demo`", "`pnpm demo && pnpm demo`"])(
	"refuses %s outside its own inline code",
	(text) => {
		expect(rules(changed("`pnpm demo`", text))).toEqual([
			"each pnpm command needs its own inline code",
		]);
	},
);

test.each([
	"`pnpm run demo`",
	"`pnpm demo --fast`",
	"`pnpm --filter @draftyak/launch-checks run runbook`",
	"`pnpm --filter @draftyak/launch-checks --fail-if-no-match run runbook -- --results <file>`",
	"`pnpm verify:m99`, unavailable for now,",
	"`pnpm verify:m99`, which is unavailable for now,",
	"`pnpm verify:m99` (unavailable for now)",
	"| `pnpm verify:m99` | Unavailable for now | It",
])("accepts %s", (text) => {
	expect(rules(changed("`pnpm demo`", text))).toEqual([]);
});

test.each([
	"```",
	"~~~",
	"<!-- hidden",
	"<details>",
	"    indented code",
	"\tindented code",
	"[hidden]: https://example.invalid",
	"code that `stays open",
])("refuses %j, which can hide a step", (text) => {
	const line = lines.indexOf(heading(4));
	const problems = checkRunbookDocument(
		lines.toSpliced(line, 0, text).join("\n"),
		scripts,
	).problems;
	expect(problems).toEqual([
		{
			rule: "fences, HTML, link definitions, indented code and open inline code are refused",
			line: line + 1,
		},
	]);
});

test("a problem names its line and step", () => {
	expect(checkRunbookDocument(changed("**Expected:**", "**Then:**", 2), scripts).problems).toEqual([
		{ rule: "Expected is missing", line: lines.indexOf(heading(2)) + 1, step: 2 },
	]);
});

test("reads what each retained step tells the owner to do and to expect, as plain text", () => {
	const texts = [
		"Prepare the synthetic input.",
		"Observe the Date of the result.",
		"the synthetic result appears.",
	];
	expect(runbookProcedures(sound)).toEqual(new Map(retained.map((step) => [step, texts])));
	const wrapped = changed(
		"2. Observe the `Date` of the result.",
		"2. Observe the **shown** `Date`\n   of the result.\n\nRepeat it on another\nsystem.",
		4,
	);
	expect(runbookProcedures(wrapped).get(4)).toEqual([
		texts[0],
		"Observe the shown Date of the result.",
		"Repeat it on another system.",
		texts[2],
	]);
});

test.each([
	{
		where: "above its prerequisites",
		from: "**Prerequisites:**",
		to: "Do it.\n\n**Prerequisites:**",
	},
	{ where: "right on top of them", from: "**Prerequisites:**", to: "Do it.\n**Prerequisites:**" },
	{ where: "behind its estimate", from: "1. Prepare", to: "Do it.\n\n1. Prepare" },
	{ where: "between its list items", from: "2. Observe", to: "\nDo it.\n\n2. Observe" },
	{ where: "behind its cleanup", from: /$/, to: "\nDo it.\n" },
])("an instruction $where is part of the step", ({ from, to }) => {
	const source = changed(from, to, 4);
	expect(rules(source)).toEqual([]);
	expect(runbookProcedures(source).get(4)).toHaveLength(4);
	expect(runbookProcedures(source).get(4)).toContain("Do it.");
});

test("the readiness record names what every step waits for", () => {
	const record = readFileSync(
		new URL("../../../docs/launch/runbook-readiness.md", import.meta.url),
		"utf8",
	);
	// Once a step has everything it waits for, its cells say "-".
	const ready = record.replace(/^(\| 3\. [^|]+\|)[^|]+\|[^|]+/m, "$1 - | - ");
	for (const source of [record, ready]) {
		const rows = source
			.split("\n")
			.filter((line) => /^\| \d/.test(line))
			.map((line) => line.split("|").map((cell) => cell.trim()));
		expect(rows).toHaveLength(runbookSteps.length);
		for (const { step, title, kind } of runbookSteps) {
			const row = rows.find((cells) => cells[1] === `${step}. ${title}`);
			if (kind === "retained") {
				expect(row?.[2]).toMatch(/^-$|\(M\d+b?\.\d+/);
				expect(row?.[3]).toMatch(/^-$|^Owner: \w/);
			} else {
				expect(row?.[2]?.toLowerCase()).toBe(kind);
				expect(row?.[3]).toMatch(/\w/);
			}
		}
	}
});

const commit = "0123456789abcdef0123456789abcdef01234567";
const source: RunbookSource = {
	commit,
	commands: checkRunbookDocument(sound, scripts).commands,
	scripts,
	unproved: new Set(),
};

function row(change: object = {}): object {
	return {
		step: 3,
		target: "linux-x64",
		platform: "linux-x64",
		command: "pnpm demo",
		outcome: "fake-passed",
		...change,
	};
}

function report(results: unknown, change: object = {}): Buffer {
	return Buffer.from(JSON.stringify({ version: 1, commit, results, ...change }));
}

function refusal(bytes: Uint8Array, given: RunbookSource = source): string {
	try {
		readRunbookReport(bytes, given);
	} catch (error) {
		if (error instanceof RunbookReportError) return error.message;
		throw error;
	}
	throw new Error("the report was accepted");
}

test.each([
	{
		name: "another version",
		bytes: report([], { version: 2 }),
		rule: "unsupported report version",
	},
	{
		name: "a stale commit",
		bytes: report([], { commit: "f".repeat(40) }),
		rule: "the report's commit is not the checked-out commit",
	},
	{
		name: "an abbreviated commit",
		bytes: report([], { commit: commit.slice(0, 12) }),
		rule: "the report's commit is not the checked-out commit",
	},
	{ name: "results that are no list", bytes: report({}), rule: "results must be a list" },
	{
		name: "a missing commit",
		bytes: report([], { commit: undefined }),
		rule: "expected exactly the fields version, commit, results",
	},
	{
		name: "an extra field",
		bytes: report([], { note: "passed" }),
		rule: "expected exactly the fields version, commit, results",
	},
	{
		name: "a list",
		bytes: Buffer.from("[]"),
		rule: "expected exactly the fields version, commit, results",
	},
	{
		name: "null",
		bytes: Buffer.from("null"),
		rule: "expected exactly the fields version, commit, results",
	},
])("refuses $name", ({ bytes, rule }) => {
	expect(refusal(bytes)).toBe(rule);
});

test.each([
	{ name: "invalid UTF-8", bytes: Buffer.concat([report([]), Buffer.from([0xff])]) },
	{
		name: "a byte order mark",
		bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), report([])]),
	},
	{ name: "text after the report", bytes: Buffer.concat([report([]), Buffer.from("{}")]) },
	{
		name: "a repeated field",
		bytes: Buffer.from(`{"version":1,"version":1,"commit":"${commit}","results":[]}`),
	},
	{ name: "an empty file", bytes: Buffer.alloc(0) },
])("refuses $name as strict JSON", ({ bytes }) => {
	expect(refusal(bytes)).toBe("the report is not strict UTF-8 JSON");
});

test("reads at most 16 KiB", () => {
	const full = Buffer.alloc(maxReportBytes, " ");
	report([row()]).copy(full);
	expect(readRunbookReport(full, source)).toEqual([row()]);
	expect(refusal(Buffer.concat([full, Buffer.from(" ")]))).toBe("the report is over 16384 bytes");
});

const rowFields = "row 1: expected exactly the fields step, target, platform, command, outcome";
test.each([
	{ change: { step: 0 }, rule: "row 1: unknown step" },
	{ change: { step: 15 }, rule: "row 1: unknown step" },
	{ change: { step: "3" }, rule: "row 1: unknown step" },
	{ change: { platform: undefined }, rule: rowFields },
	{ change: { command: undefined }, rule: rowFields },
	{ change: { note: "passed" }, rule: rowFields },
	{ change: { target: "win32-arm64" }, rule: "row 1, step 3: unknown target" },
	{ change: { platform: "win32-arm64" }, rule: "row 1, step 3: unknown platform" },
	{ change: { outcome: "installed-passed" }, rule: "row 1, step 3: unknown outcome" },
	{
		change: { command: "pnpm run demo" },
		rule: "row 1, step 3: the runbook's matrix names no such command",
	},
	{
		// The matrix names it for step 9 only.
		change: { command: "pnpm pair" },
		rule: "row 1, step 3: the runbook's matrix names no such command",
	},
])("refuses a row with $change", ({ change, rule }) => {
	expect(refusal(report([row(change)]))).toBe(rule);
});

test.each(runbookSteps.filter(({ kind }) => kind !== "retained"))(
	"takes no result for $kind step $step",
	({ step, kind }) => {
		expect(refusal(report([row({ step })]))).toBe(
			`row 1, step ${step}: ${kind} step takes no result`,
		);
	},
);

test("refuses a second row for one step and target, whatever it claims", () => {
	const other = row({ target: "darwin-arm64", platform: "darwin-arm64" });
	expect(readRunbookReport(report([row(), other]), source)).toHaveLength(2);
	for (const change of [{}, { platform: "win32-x64" }, { outcome: "fake-failed" }])
		expect(refusal(report([row(), other, row(change)]))).toBe(
			"row 3, step 3: repeated result for this target",
		);
});

test("refuses a command that the checked-out commit does not have", () => {
	expect(refusal(report([row()]), { ...source, scripts: new Map() })).toBe(
		"row 1, step 3: the command does not exist at this commit",
	);
});

test("suites cannot pass a step while one of its clauses has none", () => {
	const given: RunbookSource = {
		commit,
		commands: new Map([
			[3, ["pnpm demo", fakeCommand]],
			[7, [fakeCommand]],
		]),
		scripts: new Map([...scripts, ["@draftyak/launch-checks", new Set(["runbook:fake"])]]),
		unproved: new Set([3]),
	};
	expect(refusal(report([row({ command: fakeCommand })]), given)).toBe(
		"row 1, step 3: a clause of this step has no suite yet, so its suites can't pass it",
	);
	for (const change of [
		{ command: fakeCommand, outcome: "fake-failed" },
		{ command: fakeCommand, outcome: "real-machine-pending" },
		{ command: fakeCommand, step: 7 },
		{ command: "pnpm demo" },
	])
		expect(readRunbookReport(report([row(change)]), given)).toEqual([row(change)]);
});

test("a refusal never repeats the report's text", () => {
	const names = ["step", "target", "platform", "command", "outcome", "canary"];
	const refused = names.map((name) => report([row({ [name]: "canary" })]));
	refused.push(report([], { canary: 1 }), report([], { version: "canary" }));
	refused.push(Buffer.from('{"canary":1,"canary":1}'));
	for (const bytes of refused) expect(refusal(bytes)).not.toContain("canary");
});

test("a fake pass counts only for the platform it ran on", () => {
	const results = [
		row(),
		row({ target: "darwin-arm64" }),
		row({ step: 4, outcome: "fake-failed" }),
		row({ step: 7, outcome: "real-machine-pending" }),
	];
	const { fakePassed, open } = runbookCoverage(readRunbookReport(report(results), source));
	expect(fakePassed).toEqual({ "win32-x64": [], "darwin-arm64": [], "linux-x64": [3] });
	expect(open.filter(({ step }) => [3, 4, 7].includes(step))).toEqual([
		{ step: 3, rule: "no result", targets: ["win32-x64"] },
		{ step: 3, rule: "passed on another platform only", targets: ["darwin-arm64"] },
		{ step: 4, rule: "no result", targets: ["win32-x64", "darwin-arm64"] },
		{ step: 4, rule: "fake walkthrough failed", targets: ["linux-x64"] },
		{ step: 7, rule: "no result", targets: ["win32-x64", "darwin-arm64"] },
		{ step: 7, rule: "waits for a real machine", targets: ["linux-x64"] },
	]);
});

test("a complete fake walkthrough leaves nothing open but still requires the installed checks", () => {
	const results = retained.flatMap((step) =>
		targets.map((target) => row({ step, target, platform: target, command: commandFor(step) })),
	);
	expect(runbookCoverage(readRunbookReport(report(results), source))).toEqual({
		fakePassed: { "win32-x64": retained, "darwin-arm64": retained, "linux-x64": retained },
		open: [],
		postponedSteps: [5, 10, 11, 13, 14],
		optionalStep: 8,
		installedCandidateChecks: "required",
	});
});

test("without results every retained step is open on every target", () => {
	const { open, installedCandidateChecks } = runbookCoverage([]);
	expect(open).toEqual(retained.map((step) => ({ step, rule: "no result", targets })));
	expect(installedCandidateChecks).toBe("required");
});
