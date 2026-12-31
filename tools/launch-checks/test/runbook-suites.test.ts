import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { fakeCommand, runbookFile, runbookProcedures } from "../src/runbook.ts";
import { readCheckout, repositoryRoot } from "../src/runbook-cli.ts";
import { checkRunbookSuites, type SuiteSource } from "../src/runbook-fake.ts";
import { ownerItem, runbookSuites, type StepSuites } from "../src/runbook-suites.ts";

const root = repositoryRoot(fileURLToPath(new URL("../../..", import.meta.url)));
const checkout = readCheckout(root);
const suite = "apps/hub/test/lifecycle/session-adversarial.test.ts";
const title = "refuses an incomplete identity record instead of creating another identity";
const install = "Install the selected candidate through its documented installer and open it";
const hubConfig = "apps/hub/vitest.config.ts";

/** The problems that remain once step 1 or its sources are changed. */
function problems(change: Partial<StepSuites>, source: Partial<SuiteSource> = {}): string[] {
	return checkRunbookSuites(
		runbookSuites.map((entry) => (entry.step === 1 ? { ...entry, ...change } : entry)),
		{ ...checkout, ...source },
	);
}

function step1(): StepSuites {
	const entry = runbookSuites.find(({ step }) => step === 1);
	if (!entry) throw new Error("step 1 has no entry");
	return entry;
}

/** Step 1 with one more suite for the first clause that its suites prove. */
function withSuite(file: string, titles: readonly string[]): Partial<StepSuites> {
	return {
		proved: step1().proved.map(({ clause, tests }, index) => ({
			clause,
			tests: index === 0 ? { ...tests, [file]: titles } : tests,
		})),
	};
}

/** The checkout with one file's text changed. */
function withText(name: string, change: (text: string) => string): Partial<SuiteSource> {
	return {
		text(file) {
			const text = checkout.text(file);
			return file === name && text !== undefined ? change(text) : text;
		},
	};
}

/** The problems when a package's config may leave each of its suites out. */
function mayBeLeftOut(folder: string): string[] {
	const found = runbookSuites.flatMap(({ step, proved }) =>
		proved
			.flatMap(({ tests }) => Object.keys(tests))
			.filter((file) => file.startsWith(`${folder}/`))
			.map((file) => `step ${step}: ${file} may be left out by its package's own Vitest config`),
	);
	if (found.length === 0) throw new Error(`the runbook names no suite of ${folder}`);
	return found;
}

test("the suites on this branch fit the runbook, clause by clause", () => {
	expect(checkout.problems).toEqual([]);
	expect(problems({})).toEqual([]);
});

test("the readiness record names every backlog item that a step's open clauses wait for", () => {
	const record = readFileSync(
		new URL("../../../docs/launch/runbook-readiness.md", import.meta.url),
	);
	const rows = record.toString().split("\n");
	for (const { step, open } of runbookSuites) {
		const row = rows.find((line) => line.startsWith(`| ${step}. `)) ?? "";
		const named = row.match(/M\d+[a-z]?\.\d+/g) ?? [];
		for (const { item } of open)
			if (item !== ownerItem) expect(named, `step ${step}`).toContain(item);
	}
});

test("every retained step has one entry, in the runbook's order", () => {
	const order = "the steps must be 1, 2, 3, 4, 6, 7, 9, 12, once each and in this order";
	for (const suites of [runbookSuites.slice(1), [...runbookSuites, step1()]])
		expect(checkRunbookSuites(suites, checkout)).toEqual([order]);
});

test("a clause that the runbook words in another way is refused, and so is the new wording", () => {
	const procedures = new Map(checkout.procedures);
	const texts = procedures.get(7) ?? [];
	procedures.set(
		7,
		texts.map((text) => text.replace("A second test user", "A colleague")),
	);
	expect(problems({}, { procedures })).toEqual([
		`step 7: the runbook doesn't say "A second test user sends a DM"`,
		`step 7: no list has "A colleague sends a DM"`,
	]);
});

test("an instruction that a step gains behind its list needs a clause", () => {
	const source = checkout.text(runbookFile) ?? "";
	const last = "5. Uninstall the app and verify the documented purge completes.\n";
	const longer = source.replace(last, `${last}\nConfirm that no token of the app is left.\n`);
	expect(problems({}, { procedures: runbookProcedures(longer) })).toEqual([
		'step 7: no list has "Confirm that no token of the app is left"',
	]);
});

test("a clause stands in exactly one list", () => {
	const { proved, open } = step1();
	const tests = proved[0]?.tests ?? {};
	const twice = `step 1: "${install}" stands in two lists or overlaps another clause`;
	expect(problems({ proved: [...proved, { clause: install, tests }] })).toEqual([twice]);
	const part = { clause: "its documented installer", item: "M10.5" };
	expect(problems({ open: [...open, part] })).toEqual([
		'step 1: "its documented installer" stands in two lists or overlaps another clause',
	]);
	const others = open.filter(({ clause }) => clause !== install);
	expect(problems({ open: others })).toEqual([`step 1: no list has "${install}"`]);
	const vague = { clause: "the hub", item: "M10.5" };
	expect(problems({ open: [...open, vague] })).toEqual([
		'step 1: the runbook says "the hub" more than once',
	]);
	expect(problems({ open: others, postponed: [install] })).toEqual([
		`step 1: the runbook doesn't postpone "${install}"`,
	]);
});

test("an open clause names the backlog item that brings its suite", () => {
	const open = step1().open.map((entry) =>
		entry.clause === install ? { ...entry, item: "later" } : entry,
	);
	expect(problems({ open })).toEqual([`step 1: "${install}" names no backlog item`]);
});

test.each([
	{ file: "apps/hub/test/channels-slack/missing.test.ts", rule: "isn't a tracked file" },
	{ file: "tools/not-a-package/test/some.test.ts", rule: "belongs to no workspace package" },
	{ file: "crates/hub-client/tests/some.rs", rule: "isn't a test file that counts here" },
	{ file: "apps/hub/test/../test/some.test.ts", rule: "isn't a test file that counts here" },
	{
		file: "apps/hub/test/some.live.test.ts",
		rule: "isn't run by its package's test or test:heavy script",
	},
])("refuses $file", ({ file, rule }) => {
	expect(problems(withSuite(file, [title]))).toEqual([`step 1: ${file} ${rule}`]);
});

test("refuses a clause without a suite and a suite without a test", () => {
	const [first, ...others] = step1().proved;
	const clause = first?.clause ?? "";
	expect(problems({ proved: [{ clause, tests: {} }, ...others] })).toEqual([
		`step 1: "${clause}" names no suite`,
	]);
	expect(problems(withSuite(suite, []))).toEqual([`step 1: ${suite} is named without a test`]);
	expect(problems(withSuite(suite, ["no such title"]))).toEqual([
		`step 1: ${suite} runs no test "no such title"`,
	]);
});

test.each([
	{ name: "a suite", from: /^describe\(/m, to: "describe.skip(", rule: "off" },
	{ name: "a suite on some systems", from: /^describe\(/m, to: "describe.runIf(x)(", rule: "off" },
	{ name: "all other tests", from: /^\tit\(/m, to: "\tit.only(", rule: "off" },
	{ name: "a test", from: /^\tit\(/m, to: "\tit.skip(", rule: "off" },
	{ name: "a test on some systems", from: /^\tit\(/m, to: "\tit.skipIf(x)(", rule: "off" },
	{
		name: "a test by returning early",
		from: /^\tit\(.*$/m,
		to: '\tit("other", () => {\n\t\tif (process.platform !== "win32") return;\n',
		rule: "early",
	},
	{
		name: "the rest of a test behind a wrapped condition",
		from: /^\tit\(.*$/m,
		to: '\tit("other", () => {\n\t\tif (\n\t\t\tprocess.platform === "win32" &&\n\t\t\tx\n\t\t) {\n\t\t\tcheck();\n\t\t\treturn;\n\t\t}\n',
		rule: "early",
	},
	{
		name: "the test by a tag",
		from: `it("${title}",`,
		to: `it("${title}", { tags: ["requires:posix"] },`,
		rule: "tag",
	},
	{
		name: "its suite by a tag",
		from: 'describe("existing database",',
		to: 'describe("existing database", { tags: ["requires:windows"] },',
		rule: "tag",
	},
	{
		name: "the test by a condition",
		from: `\tit("${title}"`,
		to: `\tif (process.platform === "win32") {\n\t\tit("${title}"`,
		rule: "block",
	},
	{
		name: "the test by an else",
		from: `\tit("${title}"`,
		to: `\tif (x) {\n\t\tit("other", () => {});\n\t} else {\n\t\tit("${title}"`,
		rule: "block",
	},
	{
		name: "its suite by another name",
		from: 'describe("existing database"',
		to: 'onWindows("existing database"',
		rule: "block",
	},
])("refuses a file that switches off $name", ({ from, to, rule }) => {
	const rules: Readonly<Record<string, string>> = {
		off: "has a test or suite that can be switched off",
		early: "has a test that returns early on some targets",
		tag: "has a test or suite with a tag that leaves out a target",
		block: `has "${title}" in a block that isn't a plain suite`,
	};
	const text = checkout.text(suite) ?? "";
	expect(text.replace(from, to)).not.toBe(text);
	expect(
		problems(
			{},
			withText(suite, () => text.replace(from, to)),
		),
	).toEqual([`step 1: ${suite} ${rules[rule]}`]);
});

test.each([
	`describe.each([\n\t["one"],\n\t["two"],\n])("%s", { concurrent: false }, (name) => {\n\tit("${title}", () => {});\n});\n`,
	`describe(\n\t"wrapped",\n\t() => {\n\t\tdescribe("inner", () => {\n\t\t\tit("${title}", () => {});\n\t\t});\n\t},\n);\n`,
])("takes a test in nested and wrapped suites", (text) => {
	expect(
		problems(
			{},
			withText(suite, () => text),
		),
	).toEqual([]);
});

test("refuses suites that their package may leave out or runs without Vitest", () => {
	const narrowed = withText(
		"plugins/channel-gmail/vitest.config.ts",
		(text) => `${text}\nexport const left = { exclude: ["test/approved-reply.test.ts"] };\n`,
	);
	expect(problems({}, narrowed)).toEqual([
		"step 3: plugins/channel-gmail/test/approved-reply.test.ts may be left out by its package's own Vitest config",
		"step 6: plugins/channel-gmail/test/broker-profile.test.ts may be left out by its package's own Vitest config",
	]);
	const packages = checkout.packages.map((entry) =>
		entry.folder === "plugins/channel-gmail"
			? { ...entry, scripts: { ...entry.scripts, test: "node --test" } }
			: entry,
	);
	expect(problems({}, { packages })).toEqual([
		"step 3: plugins/channel-gmail/test/approved-reply.test.ts isn't run by its package's test or test:heavy script",
		"step 6: plugins/channel-gmail/test/broker-profile.test.ts isn't run by its package's test or test:heavy script",
	]);
});

test.each([
	'config.test.include = ["test/authz/**/*.test.ts"];',
	'config.test.exclude = ["test/authz/**"];',
	'config.test.dir = "test/authz";',
	"config.test.testNamePattern = /restore/;",
	'config.test.tagsFilter = ["!requires:posix"];',
	'process.env.DRAFTYAK_HUB_MAIL_TESTS = "only";',
	'if (mailTests === "only" && env) config.test.include = ["test/{outbox,sync}/**/*.test.{ts,tsx}"];',
])("refuses the hub's suites when its config also has the line %s", (line) => {
	const text = checkout.text(hubConfig) ?? "";
	const longer = text.replace(/^\treturn config;$/m, (end) => `\t${line}\n${end}`);
	expect(longer).not.toBe(text);
	expect(
		problems(
			{},
			withText(hubConfig, () => longer),
		),
	).toEqual(mayBeLeftOut("apps/hub"));
});

test.each([
	{
		name: "leaves out other folders",
		from: '"test/{outbox,sync}/**"',
		to: '"test/{authz,sync}/**"',
	},
	{ name: "runs other folders alone", from: '["test/{outbox,sync}/', to: '["test/{authz,sync}/' },
	{
		name: "asks another variable",
		from: "process.env.DRAFTYAK_HUB_MAIL_TESTS",
		to: "process.env.CI",
	},
	{ name: "asks none", from: "process.env.DRAFTYAK_HUB_MAIL_TESTS", to: '"only"' },
	{ name: "splits other runs", from: 'env.mode === "test"', to: 'env.mode !== "test"' },
	{ name: "runs them alone unasked", from: 'mailTests === "only"', to: 'mailTests !== "only"' },
	{ name: "leaves them out unasked", from: 'mailTests === "false"', to: 'mailTests !== "false"' },
])("refuses the hub's suites when its config $name", ({ from, to }) => {
	const text = checkout.text(hubConfig) ?? "";
	expect(text.split(from)).toHaveLength(2);
	expect(
		problems(
			{},
			withText(hubConfig, () => text.replace(from, to)),
		),
	).toEqual(mayBeLeftOut("apps/hub"));
});

test("refuses the hub's lines in the config of another package", () => {
	const split = checkout.text(hubConfig) ?? "";
	const other = withText("plugins/channel-gmail/vitest.config.ts", () => split);
	expect(problems({}, other)).toEqual(mayBeLeftOut("plugins/channel-gmail"));
});

test("the matrix names the command for the steps that have suites, and for no other", () => {
	const rule = "the matrix must name runbook:fake exactly while the step has suites";
	const commands = new Map(checkout.commands).set(1, ["pnpm demo"]).set(2, [fakeCommand]);
	expect(problems({}, { commands })).toEqual([`step 1: ${rule}`, `step 2: ${rule}`]);
});
