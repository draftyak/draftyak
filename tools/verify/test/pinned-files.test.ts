import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PinnedFile } from "../lib/allowed.ts";
import { GATE_CHECKS, type GateCheck, gateWith, LEFTOVER_STOP_LINE } from "../lib/gate.ts";
import { type GitRunner, listCheckout, packageDirs } from "../lib/listing.ts";
import { judgePins } from "../lib/pins.ts";
import { Checkout } from "../lib/safe-fs.ts";
import { preinstallMain } from "../preinstall.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import { GATE_TREE } from "./gate-run.ts";
import {
	canLink,
	fixtureFactory,
	gitEnvOf,
	readerSpy,
	scrub,
	spawnSpy,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// The ordinary files that may connect to a reserved package (lib/pins.ts), with made-up entries on
// synthetic checkouts. Reserved words are built at run time and every compared path is scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const w = word();
const foldsCase = process.platform === "win32" || process.platform === "darwin";
// The reserved packages: one a pinned file of an app imports, one that one's code reads by its path,
// one a pinned file of a tool imports, and a spike.
const NAME = `@x/plan-${w}`;
const SLOT_NAME = `@x/slot-${w}`;
const PLAN = `packages/plan-${w}/`;
const KIT = `packages/kit-${w}/`;
const SLOT = `plugins/slot-${w}/`;
const SPIKE = `spikes/s1-${w}/`;
const ROOTS: readonly string[] = [PLAN, KIT, SLOT, SPIKE];

const json = (value: unknown): string => `${JSON.stringify(value)}\n`;
const sha256 = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
// A function that imports a module of the package, as Biome lays it out.
const loader = (specifier: string, name = "loadPlan"): string =>
	`export const ${name} = (): Promise<typeof import("${specifier}")> =>\n\timport("${specifier}");\n`;
const PLAN_FILE = "apps/h/src/plan.ts";
const PLAN_TEXT = loader(`${NAME}/compose`);
const SLOT_FILE = "tools/t/src/slot.ts";
const SLOT_TEXT = loader(`${SLOT_NAME}/facts`, "loadSlot");

const planPin = (file = PLAN_FILE, text = PLAN_TEXT): PinnedFile => ({
	on: "m7",
	file,
	sha256: sha256(text),
	root: PLAN,
	name: NAME,
});
const slotPin = (file = SLOT_FILE, text = SLOT_TEXT): PinnedFile => ({
	on: "m7",
	file,
	sha256: sha256(text),
	root: SLOT,
	name: SLOT_NAME,
});
const PINS: readonly PinnedFile[] = [planPin(), slotPin()];

const PAGE = "docs/roadmap/m7.md";
const manifest = (name: string, more: Readonly<Record<string, unknown>> = {}): string =>
	json({
		name,
		type: "module",
		scripts: { test: "x", typecheck: "x", "test:heavy": "x", "test:live": "x" },
		exports: { "./*": "./src/*.ts" },
		...more,
	});
const RESERVED: Readonly<Record<string, string>> = {
	[`${PLAN}package.json`]: manifest(NAME),
	[`${PLAN}tsconfig.json`]: json({ compilerOptions: { noEmit: true }, include: ["src"] }),
	[`${PLAN}src/compose.ts`]:
		'import { state } from "./state.ts";\n\nexport const compose = (): number => state;\n',
	[`${PLAN}src/state.ts`]: "export const state = 1;\n",
	[`${PLAN}src/apart.ts`]: "export const apart = 1;\n",
	[`${KIT}package.json`]: manifest(`@x/kit-${w}`),
	[`${KIT}src/kit.ts`]: "export const kit = 1;\n",
	[`${SLOT}package.json`]: manifest(SLOT_NAME),
	[`${SLOT}src/facts.ts`]: "export const facts = 1;\n",
	[`${SLOT}src/index.ts`]: "export const slot = 1;\n",
	[`${SPIKE}package.json`]: manifest(`@x/s1-${w}`),
};

// --- the entries and the files themselves, on a folder with an index given as a list ---

interface Judged {
	readonly held: readonly string[];
	readonly links: readonly string[];
	readonly refused: readonly string[];
	readonly opens: readonly string[];
}

// A folder with the two reserved packages' package.json files and `files`.
function folder(files: Readonly<Record<string, string>> = {}): TempRepo {
	const repo = tempRepo();
	repos.push(repo);
	for (const root of [PLAN, SLOT]) {
		repo.write(`${root}package.json`, RESERVED[`${root}package.json`] ?? "");
	}
	for (const [file, text] of Object.entries(files)) repo.write(file, text);
	return repo;
}

function judge(
	repo: TempRepo,
	pins: readonly PinnedFile[],
	tracked: readonly string[] = [PAGE, ...pins.map(({ file }) => file)],
	allowedRoots: readonly string[] = ROOTS,
): Judged {
	const spy = readerSpy(repo.dir);
	const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots });
	const { held, links, refused } = judgePins(checkout, tracked, pins);
	return {
		held: held.map(({ file }) => scrub(file)),
		links: links.map(({ importer, name, link }) => scrub(`${importer} ${name} ${link}`)),
		refused: refused.map(({ rel, kind }) => `${scrub(rel)} (${kind})`),
		opens: spy.opens,
	};
}

describe("an entry of the list", () => {
	const NAMED = ["test", "tests", "spec", "specs", "e2e", "fixture", "fixtures", "mock", "mocks"];
	NAMED.push("script", "scripts", "bin", "config", "configs", "setup");

	it("holds a file of an app and one of a tool, each as pinned, with the link it needs", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT, [SLOT_FILE]: SLOT_TEXT });
		expect(judge(repo, PINS)).toEqual({
			held: [PLAN_FILE, SLOT_FILE],
			links: [
				"apps/h @x/plan-<reserved> ../../packages/plan-<reserved>",
				"tools/t @x/slot-<reserved> ../../plugins/slot-<reserved>",
			],
			refused: [],
			opens: [
				PLAN_FILE,
				"packages/plan-<reserved>/package.json",
				SLOT_FILE,
				"plugins/slot-<reserved>/package.json",
			],
		});
	});

	it("holds a file of any ordinary package, in any folder below its src, on any branch", () => {
		for (const [file, on] of [
			["packages/a-1/src/b-2/c-3.ts", "m7b"],
			["plugins/p/src/contest/scripting.ts", "m10"],
		] as const) {
			const repo = folder({ [file]: PLAN_TEXT });
			const answer = judge(repo, [{ ...planPin(file), on }], [`docs/roadmap/${on}.md`, file]);
			expect([answer.held, answer.refused]).toEqual([[file], []]);
		}
	});

	it("refuses a path that is no plain source file's in an ordinary package, and reads nothing for it", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT });
		for (const file of [
			// In an allowed folder, by its reserved name and by another.
			`${PLAN}src/plan.ts`,
			"packages/open/src/plan.ts",
			`apps/h/src/plan-${w}.ts`,
			// Absolute, climbing, or in another spelling.
			"/apps/h/src/plan.ts",
			"C:/apps/h/src/plan.ts",
			"../h/src/plan.ts",
			"apps/h/src/../src/plan.ts",
			"apps\\h\\src\\plan.ts",
			"Apps/h/src/plan.ts",
			"apps/H/src/plan.ts",
			"apps/h/src/Plan.ts",
			// Outside the package's own src.
			"apps/h/plan.ts",
			"apps/h/lib/plan.ts",
			"apps/h/sub/src/plan.ts",
			// A test's, a script's or a config's name, for the file or a folder below src.
			...NAMED.flatMap((name) => [`apps/h/src/${name}.ts`, `apps/h/src/a/${name}/plan.ts`]),
			// A test.
			"apps/h/src/plan.test.ts",
			"apps/h/test/plan.ts",
			// A config.
			"apps/h/vitest.config.ts",
			"apps/h/src/plan.config.ts",
			// A script.
			"apps/h/scripts/plan.ts",
			"tools/t/plan.ts",
			"tools/t/lib/plan.ts",
			"spikes/s1/src/plan.ts",
			"scripts/plan.ts",
			// Another kind of file.
			"apps/h/src/plan.d.ts",
			"apps/h/src/plan.tsx",
			"apps/h/src/plan.mjs",
			"apps/h/src/plan-ts",
			"apps/h/package.json",
			"",
		]) {
			const { held, refused, opens } = judge(repo, [planPin(file)], undefined, [
				...ROOTS,
				"packages/open/",
			]);
			expect([held, refused, opens]).toEqual([[], [`${scrub(file)} (entry)`], []]);
		}
	});

	it("refuses a branch, hash, folder or package name of another form", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT });
		const pin = planPin();
		for (const change of [
			{ on: "main" },
			{ on: "m7/x" },
			{ on: "xm7" },
			{ on: "m" },
			{ on: "m123" },
			{ on: "" },
			{ sha256: pin.sha256.toUpperCase() },
			{ sha256: pin.sha256.slice(1) },
			{ sha256: `0${pin.sha256}` },
			{ sha256: `${pin.sha256}0` },
			{ root: PLAN.slice(0, -1) },
			{ root: "packages/plan/" },
			{ root: `${PLAN}src/` },
			{ name: "@x/plan" },
			{ name: `plan-${w}` },
			{ name: `${NAME}/compose` },
			{ name: `npm:${NAME}` },
			{ name: NAME.toUpperCase() },
			{ name: `@x/a plan-${w}` },
		]) {
			expect(judge(repo, [{ ...pin, ...change }]).refused).toEqual([`${PLAN_FILE} (entry)`]);
		}
		expect(judge(repo, [pin]).refused).toEqual([]);
	});

	it("refuses an entry that is out of order or given twice", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT, [SLOT_FILE]: SLOT_TEXT });
		const unsorted = judge(repo, [slotPin(), planPin()]);
		expect([unsorted.held, unsorted.refused]).toEqual([[SLOT_FILE], [`${PLAN_FILE} (entry)`]]);
		const [a, b, c] = ["a", "b", "c"].map((name) => planPin(`apps/h/src/${name}.ts`));
		const between = judge(repo, [a, c, b] as readonly PinnedFile[]);
		expect(between.refused).toContain("apps/h/src/b.ts (entry)");
		const twice = judge(repo, [planPin(), planPin(), slotPin()]);
		expect([twice.held, twice.refused]).toEqual([[PLAN_FILE, SLOT_FILE], [`${PLAN_FILE} (entry)`]]);
	});
});

describe("a pinned file on disk", () => {
	it("refuses other bytes than the pinned ones, a byte order mark and another line end among them", () => {
		const repo = folder();
		for (const [text, refused] of [
			[PLAN_TEXT, []],
			[`${PLAN_TEXT}\n`, [`${PLAN_FILE} (changed)`]],
			[`\ufeff${PLAN_TEXT}`, [`${PLAN_FILE} (changed)`]],
			[PLAN_TEXT.replaceAll("\n", "\r\n"), [`${PLAN_FILE} (changed)`]],
		] as const) {
			repo.write(PLAN_FILE, text);
			expect(judge(repo, [planPin()]).refused).toEqual(refused);
		}
	});

	it("refuses a file the checked reader can't read, whatever its hash", () => {
		const text = `${PLAN_TEXT}\0`;
		const repo = folder({ [PLAN_FILE]: text });
		expect(judge(repo, [planPin(PLAN_FILE, text)]).refused).toEqual([`${PLAN_FILE} (unreadable)`]);
	});

	it("refuses a file reached through a linked folder, a hard link and a folder in its place, unread", () => {
		const linked = folder({ "apps/real/src/plan.ts": PLAN_TEXT });
		linked.link("apps/h", "apps/real", "junction");
		const hard = folder({ "apps/h/src/other.ts": PLAN_TEXT });
		hard.hardlink(PLAN_FILE, "apps/h/src/other.ts");
		const replaced = folder();
		mkdirSync(path.join(replaced.dir, PLAN_FILE), { recursive: true });
		const answers = [linked, hard, replaced].map((repo) => {
			const { held, refused, opens } = judge(repo, [planPin()]);
			return [held, refused, opens];
		});
		expect(answers).toEqual([
			[[], [`${PLAN_FILE} (link)`], []],
			[[], [`${PLAN_FILE} (hardlink)`], []],
			[[], [`${PLAN_FILE} (dir)`], []],
		]);
	});

	it.runIf(canLink("file"))("refuses a symlink to a file with the pinned bytes, unread", () => {
		const repo = folder({ "apps/h/src/other.ts": PLAN_TEXT });
		repo.link(PLAN_FILE, "apps/h/src/other.ts", "file");
		const { held, refused, opens } = judge(repo, [planPin()]);
		expect([held, refused, opens]).toEqual([[], [`${PLAN_FILE} (link)`], []]);
	});

	it("refuses a file that isn't in the index as spelled, and one the disk spells otherwise", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT });
		for (const tracked of [[PAGE], [PAGE, "apps/h/src/Plan.ts"], []]) {
			expect(judge(repo, [planPin()], tracked).refused).toEqual([`${PLAN_FILE} (unlisted)`]);
		}
		const cased = folder({ "apps/h/src/Plan.ts": PLAN_TEXT });
		const { refused, opens } = judge(cased, [planPin()]);
		expect([refused, opens]).toEqual([
			[`${PLAN_FILE} (${foldsCase ? "spelling" : "missing"})`],
			[],
		]);
	});

	it("refuses a missing file where the index holds its branch's roadmap page or the file, and passes it elsewhere", () => {
		const repo = folder();
		for (const [tracked, refused] of [
			[[], []],
			[["docs/roadmap/m6.md", `docs/roadmap/m7-${w}.md`], []],
			[[PAGE], [`${PLAN_FILE} (missing)`]],
			[[PLAN_FILE], [`${PLAN_FILE} (missing)`]],
		] as const) {
			const answer = judge(repo, [planPin()], tracked);
			expect([answer.held, answer.links, answer.refused]).toEqual([[], [], refused]);
		}
	});

	it("refuses a file that is here without its branch's roadmap page", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT });
		const answer = judge(repo, [planPin()], ["docs/roadmap/m6.md", PLAN_FILE]);
		expect([answer.held, answer.refused]).toEqual([[], [`${PLAN_FILE} (early)`]]);
	});

	it("refuses a reserved package.json that is missing or gives another name", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT, [SLOT_FILE]: SLOT_TEXT });
		const refused = ["packages/plan-<reserved>/package.json (package)"];
		for (const text of [manifest(`@x/other-${w}`), json({}), "[]\n", "{\n"]) {
			repo.write(`${PLAN}package.json`, text);
			expect(judge(repo, [planPin()]).refused).toEqual(refused);
		}
		rmSync(path.join(repo.dir, `${PLAN}package.json`));
		expect(judge(repo, [planPin()]).refused).toEqual(refused);
		rmSync(path.join(repo.dir, `${SLOT}package.json`));
		expect(judge(repo, [slotPin()]).refused).toEqual([
			"plugins/slot-<reserved>/package.json (package)",
		]);
	});

	it("refuses a reserved package whose package.json gives a bin or a build script", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT });
		for (const [more, held] of [
			[{ scripts: undefined }, true],
			[{ scripts: { test: "x", prebuild: "x" } }, true],
			[{ scripts: { build: "x" } }, false],
			[{ scripts: { build: "" } }, false],
			[{ scripts: "build" }, false],
			[{ scripts: null }, false],
			[{ bin: "./src/compose.ts" }, false],
			[{ bin: { x: "./src/compose.ts" } }, false],
			[{ bin: null }, false],
			[{ directories: { bin: "./src" } }, false],
		] as const) {
			repo.write(`${PLAN}package.json`, manifest(NAME, more));
			const answer = judge(repo, [planPin()]);
			expect([more, answer.held, answer.refused]).toEqual([
				more,
				held ? [PLAN_FILE] : [],
				held ? [] : ["packages/plan-<reserved>/package.json (package)"],
			]);
		}
	});

	it("refuses a reserved package whose turbo.json names a build task or extends more than the root's", () => {
		const repo = folder({ [PLAN_FILE]: PLAN_TEXT });
		const extended = '{ "extends": ["//"]';
		for (const [text, held] of [
			[`${extended} }\n`, true],
			['{\n\t"extends" : [ "//" ],\n\t"tasks": { "test": { "env": ["A"] } }\n}\n', true],
			[`${extended}, "tasks": { "build": { "dependsOn": ["test"] } } }\n`, false],
			[`${extended}, "tasks": { "test": { "dependsOn": ["build"] } } }\n`, false],
			[`${extended}, "tasks": { "b\\u0075ild": {} } }\n`, false],
			[`${extended}, "pipeline": {} }\n`, false],
			[`${extended}, "extends": ["//", "a"] }\n`, false],
			['{ "extends": ["//", "a"] }\n', false],
			['{ "extends": ["a"] }\n', false],
			['{ "tasks": {} }\n', false],
			[`${extended} }\0\n`, false],
		] as const) {
			repo.write(`${PLAN}turbo.json`, text);
			const answer = judge(repo, [planPin()]);
			expect([text, answer.held, answer.refused]).toEqual([
				text,
				held ? [PLAN_FILE] : [],
				held ? [] : ["packages/plan-<reserved>/turbo.json (package)"],
			]);
		}
		rmSync(path.join(repo.dir, `${PLAN}turbo.json`));
		mkdirSync(path.join(repo.dir, `${PLAN}turbo.json`));
		expect(judge(repo, [planPin()]).refused).toEqual([
			"packages/plan-<reserved>/turbo.json (package)",
		]);
	});
});

describe("a pinned file's text", () => {
	// Whether an entry with the text's own hash is held.
	const holds = (repo: TempRepo, text: string): boolean => {
		repo.write(PLAN_FILE, text);
		const { held, refused } = judge(repo, [planPin(PLAN_FILE, text)]);
		if (held.length === 0) expect(refused).toEqual([`${PLAN_FILE} (unsupported)`]);
		return held.length === 1;
	};
	const imported = `import("${NAME}/compose")`;

	it("is functions that each import a module of the one package when called, in each of Biome's layouts", () => {
		const repo = folder();
		for (const text of [
			PLAN_TEXT,
			`// Loads the plan when it is asked for.\n${PLAN_TEXT}`,
			`${PLAN_TEXT}\n// The plan's state.\n${loader(`${NAME}/state`, "loadState")}`,
			`export const load = (): Promise<typeof ${imported}> => ${imported};\n`,
			`export const load = (): Promise<\n\ttypeof ${imported}\n> => ${imported};\n`,
			loader(NAME),
			loader(`${NAME}/a/b-1`),
		]) {
			expect([scrub(text), holds(repo, text)]).toEqual([scrub(text), true]);
		}
	});

	it("is nothing else: no second package, re-export, static or top-level import, computed or other name, and no other code", () => {
		const repo = folder();
		const second = loader(`${SLOT_NAME}/facts`, "loadSlot");
		for (const text of [
			`${PLAN_TEXT}\n${second}`,
			second,
			`export const PLAN = { id: "plan-${w}", folder: "packages/plan-${w}" } as const;\n`,
			`export { compose } from "${NAME}/compose";\n`,
			`export * from "${NAME}/compose";\n`,
			`${PLAN_TEXT}export type { Plan } from "${NAME}/compose";\n`,
			`import { compose } from "${NAME}/compose";\n\nexport const plan = compose;\n`,
			`import "${NAME}/compose";\n${PLAN_TEXT}`,
			`import type { Plan } from "${NAME}/compose";\n${PLAN_TEXT}`,
			`export const plan = ${imported};\n`,
			`export const plan = await ${imported};\n`,
			`${PLAN_TEXT}void loadPlan();\n`,
			`${PLAN_TEXT}export const id = "x";\n`,
			`export const load = (): Promise<unknown> => ${imported};\n`,
			`export const load = (): Promise<typeof import("${NAME}/state")> => ${imported};\n`,
			`export const load = (name: string): Promise<unknown> => import(name);\n`,
			`export const load = async (): Promise<typeof ${imported}> => ${imported};\n`,
			loader(`${NAME}x/compose`),
			loader(`${NAME}/../../kit-${w}/src/kit`),
			loader(`../../../packages/plan-${w}/src/compose.ts`),
			loader(`${NAME}/Compose`),
			loader(`${NAME}/compose`, `load_${w}`),
			// One that awaiting the file's own import() would call.
			loader(`${NAME}/compose`, "then"),
			`// The ${w} plan.\n${PLAN_TEXT}`,
			`/* The plan. */\n${PLAN_TEXT}`,
			// A comment a tool reads, one that ends before its line does, and code before one.
			`// @ts-nocheck\n${PLAN_TEXT}`,
			`//# sourceMappingURL=plan.js.map\n${PLAN_TEXT}`,
			`/// <reference types="node" />\n${PLAN_TEXT}`,
			`// The plan.\u2028void loadPlan();\n${PLAN_TEXT}`,
			`// The plan.\rvoid loadPlan();\n${PLAN_TEXT}`,
			`${PLAN_TEXT}void loadPlan(); // now\n`,
			// Another layout than Biome's, and another form than an exported function's.
			PLAN_TEXT.replaceAll("\n", "\r\n"),
			PLAN_TEXT.replace("\t", "  "),
			PLAN_TEXT.replace(";", ""),
			PLAN_TEXT.replaceAll('"', "'"),
			PLAN_TEXT.replace("export ", ""),
			PLAN_TEXT.replace("const", "let"),
			PLAN_TEXT.replace("loadPlan", "loadPlan: unknown"),
			`export const load = (at = 1): Promise<typeof ${imported}> => ${imported};\n`,
			`export const load = (): Promise<typeof ${imported} | null> => ${imported};\n`,
			// No reserved package any more.
			loader("@x/plan/compose"),
			"export {};\n",
			"// Nothing yet.\n",
			"",
		]) {
			expect([scrub(text), holds(repo, text)]).toEqual([scrub(text), false]);
		}
	});
});

// --- the gate and the pre-install check on a checkout ---

const lockfile = (...importers: readonly (readonly string[])[]): string =>
	[
		"lockfileVersion: '9.0'",
		"",
		"settings:",
		"  autoInstallPeers: true",
		"  excludeLinksFromLockfile: false",
		"",
		"importers:",
		"",
		"  .: {}",
		"",
		...importers.flat(),
	].join("\n");
// A package's link to a reserved one: the hub's own in its dependencies, but for what is given.
interface Link {
	readonly from?: string;
	readonly field?: string;
	readonly name?: string;
	readonly spec?: string;
	readonly to?: string;
}
// The lines pnpm writes to the lockfile for it.
const linked = (link: Link = {}): string[] => [
	`  ${link.from ?? "apps/h"}:`,
	`    ${link.field ?? "dependencies"}:`,
	`      '${link.name ?? NAME}':`,
	`        specifier: ${link.spec ?? "workspace:*"}`,
	`        version: link:../../${link.to ?? `packages/plan-${w}`}`,
	"",
];
const depends = (link: Link = {}): string =>
	json({
		name: path.posix.basename(link.from ?? "apps/h"),
		type: "module",
		[link.field ?? "dependencies"]: { [link.name ?? NAME]: link.spec ?? "workspace:*" },
	});
// The tool's own link.
const TOOL: Link = { from: "tools/t", name: SLOT_NAME, to: `plugins/slot-${w}` };

const TREE: Readonly<Record<string, string>> = {
	...GATE_TREE,
	...RESERVED,
	[PAGE]: "m7\n",
	"vitest.shared.ts": fixtureFactory,
	"apps/h/package.json": depends(),
	"apps/h/tsconfig.json": json({ compilerOptions: { noEmit: true }, include: ["src", "test"] }),
	"apps/h/vitest.config.ts":
		'import { vitestConfig } from "../../vitest.shared.ts";\n\nexport default vitestConfig();\n',
	"apps/h/src/index.ts": 'export { loadPlan } from "./plan.ts";\n',
	[PLAN_FILE]: PLAN_TEXT,
	"apps/h/test/h.test.ts": 'import { loadPlan } from "../src/index.ts";\n\nvoid loadPlan;\n',
	"tools/t/package.json": depends(TOOL),
	"tools/t/src/index.ts": 'export { loadSlot } from "./slot.ts";\n',
	[SLOT_FILE]: SLOT_TEXT,
	"pnpm-lock.yaml": lockfile(linked(), linked(TOOL)),
};

// A checkout and what git's listing calls answer for it: the files it was made with, each in the
// index, and none beside them.
interface Listed {
	readonly repo: TempRepo;
	readonly git: GitRunner;
}

// TREE with `files` changed (null leaves one out).
function checkout(files: Readonly<Record<string, string | null>> = {}): Listed {
	const repo = tempRepo();
	repos.push(repo);
	const index: string[] = [];
	for (const [file, text] of Object.entries({ ...TREE, ...files })) {
		if (text === null) continue;
		repo.write(file, text);
		index.push(`100644 ${"0".repeat(40)} 0\t${file}\0`);
	}
	const { git } = spawnSpy((_command, args) => {
		if (args.includes("rev-parse")) return { code: 0, stdout: repo.dir };
		return { code: 0, stdout: args.includes("-s") ? index.join("") : "" };
	});
	return { repo, git };
}

interface Run {
	// What the gate refuses, as --names gives it, a lockfile's line without its number.
	readonly refused: readonly string[];
	// The files it opened in the allowed folders.
	readonly held: readonly string[];
}

async function gate(
	{ repo, git }: Listed,
	checks: readonly GateCheck[] = GATE_CHECKS,
	pinnedFiles: readonly PinnedFile[] = PINS,
): Promise<Run> {
	const spy = readerSpy(repo.dir);
	const run = await gateWith(checks, {
		root: repo.dir,
		names: true,
		env: gitEnvOf(repo),
		fs: spy.fs,
		git,
		allowedRoots: ROOTS,
		allowedDocs: [],
		pinnedFiles,
	});
	const stops = [STOP_LINE, LEFTOVER_STOP_LINE];
	const lines = run.ok ? [] : run.lines.filter((line) => !stops.includes(line));
	return {
		refused: lines
			.flatMap((line) => scrub(line.slice(line.lastIndexOf(": ") + 2)).split(", "))
			.map((name) => name.replace(/:\d+$/, " (line)")),
		held: [...new Set(spy.opens.filter((rel) => rel.includes("<reserved>")))].sort(),
	};
}

// Whether the pre-install check passes the checkout.
async function installs(
	{ repo, git }: Listed,
	pinnedFiles: readonly PinnedFile[] = PINS,
): Promise<boolean> {
	const code = await preinstallMain([], repo.dir, {
		print: () => {},
		listCheckout: (root) => listCheckout(root, { env: gitEnvOf(repo), git }),
		packageDirs,
		checkout: (root) => new Checkout(root, undefined, { allowedRoots: ROOTS }),
		judgePins: (at, tracked) => judgePins(at, tracked, pinnedFiles),
	});
	return code === 0;
}

const RULES: readonly GateCheck[] = ["tree-rules", "pinned-files", "lockfile"];
// The two lines of one link that name the package, and the check of the whole lockfile.
const LINK = ["pnpm-lock.yaml (line)", "pnpm-lock.yaml (line)"] as const;
const LOCK = [...LINK, "pnpm-lock.yaml (unsupported)"] as const;

describe("a checkout with pinned files", () => {
	it("passes the gate and the pre-install check, which open only what the files lead to in the reserved packages", async () => {
		const listed = checkout();
		expect(await gate(listed)).toEqual({
			refused: [],
			held: [
				"packages/plan-<reserved>/package.json",
				"packages/plan-<reserved>/src/compose.ts",
				"packages/plan-<reserved>/src/state.ts",
				"packages/plan-<reserved>/tsconfig.json",
				"plugins/slot-<reserved>/package.json",
				"plugins/slot-<reserved>/src/facts.ts",
			],
		});
		expect(await installs(listed)).toBe(true);
	});

	it("is refused in each place without the list, and nothing is opened in the reserved packages", async () => {
		const listed = checkout();
		expect(await gate(listed, GATE_CHECKS, [])).toEqual({
			refused: [
				"apps/h/package.json",
				PLAN_FILE,
				"tools/t/package.json",
				SLOT_FILE,
				...LINK,
				...LOCK,
			],
			held: [],
		});
		expect(await installs(listed, [])).toBe(false);
	});

	// The checkout without the pinned files and what uses them.
	const without: Readonly<Record<string, string | null>> = {
		"apps/h/package.json": json({ name: "h" }),
		"apps/h/src/index.ts": "export {};\n",
		[PLAN_FILE]: null,
		"apps/h/test/h.test.ts": null,
		"tools/t/package.json": json({ name: "t" }),
		"tools/t/src/index.ts": "export {};\n",
		[SLOT_FILE]: null,
		"pnpm-lock.yaml": lockfile(),
	};

	it("passes without the files where their branch hasn't arrived", async () => {
		const listed = checkout({ ...without, [PAGE]: null });
		expect(await gate(listed, RULES)).toEqual({ refused: [], held: [] });
		expect(await installs(listed)).toBe(true);
	});

	it("is refused without one of them where it has", async () => {
		expect((await gate(checkout(without), RULES)).refused).toEqual([
			`${PLAN_FILE} (missing)`,
			`${SLOT_FILE} (missing)`,
		]);
	});

	it("is refused by both checks while git doesn't track a pinned file", async () => {
		const { repo, git } = checkout({ [PLAN_FILE]: null });
		repo.write(PLAN_FILE, PLAN_TEXT);
		const untracked: GitRunner = async (args, options) =>
			args.includes("-o") ? { code: 0, stdout: `${PLAN_FILE}\0` } : git(args, options);
		const listed = { repo, git: untracked };
		expect((await gate(listed, ["pinned-files"])).refused).toEqual([`${PLAN_FILE} (unlisted)`]);
		expect(await installs(listed)).toBe(false);
	});

	it("is refused with everything its pin allowed once a pinned file changes", async () => {
		const listed = checkout({ [PLAN_FILE]: `// Loads the plan.\n${PLAN_TEXT}` });
		expect((await gate(listed, RULES)).refused).toEqual([
			"apps/h/package.json",
			PLAN_FILE,
			...LINK,
			`${PLAN_FILE} (changed)`,
			"pnpm-lock.yaml (unsupported)",
		]);
		expect(await installs(listed)).toBe(false);
	});

	it.each<[string, string, string]>([
		[
			"a static import of the package in a test",
			"apps/h/test/h.test.ts",
			`import { compose } from "${NAME}/compose";\n\nvoid compose;\n`,
		],
		[
			"an import() of it in another module",
			"apps/h/src/other.ts",
			`export const load = (): Promise<unknown> => import("${NAME}/compose");\n`,
		],
		[
			"a file of it by path",
			"apps/h/src/other.ts",
			`export { state } from "../../../packages/plan-${w}/src/state.ts";\n`,
		],
		[
			"a connected package's folder name",
			"apps/h/src/other.ts",
			`export const IDS = ["mail", "slot-${w}"] as const;\n`,
		],
		[
			"another reserved package's folder name",
			"apps/h/test/h.test.ts",
			`export const FOLDER = "packages/kit-${w}";\n`,
		],
	])("doesn't let an ordinary file outside the list name one: %s", async (_label, file, text) => {
		expect((await gate(checkout({ [file]: text }), RULES)).refused).toEqual([file]);
	});

	it("lets a tool name a reserved spike's files", async () => {
		const text = `export const NOTES = "${SPIKE}notes/sources.md";\n`;
		expect((await gate(checkout({ "apps/h/src/other.ts": text }), RULES)).refused).toEqual([]);
	});

	it.each<[string, Readonly<Record<string, string>>, readonly string[]]>([
		[
			"of another package",
			{
				"apps/i/package.json": depends({ from: "apps/i" }),
				"pnpm-lock.yaml": lockfile(linked(), linked({ from: "apps/i" }), linked(TOOL)),
			},
			["apps/i/package.json", ...LOCK],
		],
		[
			"in another field",
			{
				"apps/h/package.json": depends({ field: "devDependencies" }),
				"pnpm-lock.yaml": lockfile(linked({ field: "devDependencies" }), linked(TOOL)),
			},
			["apps/h/package.json", ...LOCK],
		],
		[
			"with another spec",
			{
				"apps/h/package.json": depends({ spec: "workspace:^" }),
				"pnpm-lock.yaml": lockfile(linked({ spec: "workspace:^" }), linked(TOOL)),
			},
			["apps/h/package.json", ...LOCK],
		],
		[
			"on the reserved package another one's pinned file imports",
			{
				"apps/h/package.json": depends({ name: SLOT_NAME }),
				"pnpm-lock.yaml": lockfile(linked({ ...TOOL, from: "apps/h" }), linked(TOOL)),
			},
			["apps/h/package.json", ...LOCK],
		],
		[
			"that the lockfile links to another reserved folder",
			{ "pnpm-lock.yaml": lockfile(linked({ to: `plugins/slot-${w}` }), linked(TOOL)) },
			LOCK,
		],
	])(
		"has no other dependency allowed, by the gate or the pre-install check: one %s",
		async (_label, files, refused) => {
			const listed = checkout(files);
			expect((await gate(listed, RULES)).refused).toEqual(refused);
			expect(await installs(listed)).toBe(false);
		},
	);
});

describe("what would start more than the import() a pinned file makes", () => {
	it("is no bin and no build script of the reserved package, by the gate or the pre-install check", async () => {
		for (const more of [{ bin: { x: "./src/apart.ts" } }, { scripts: { build: "x" } }]) {
			const listed = checkout({ [`${PLAN}package.json`]: manifest(NAME, more) });
			expect((await gate(listed, RULES)).refused).toEqual([
				"apps/h/package.json",
				PLAN_FILE,
				...LINK,
				"packages/plan-<reserved>/package.json (package)",
				"pnpm-lock.yaml (unsupported)",
			]);
			expect(await installs(listed)).toBe(false);
		}
	});

	it("is no listed file in a node_modules folder of a reserved package", async () => {
		const files = { [`${PLAN}node_modules/x/index.js`]: "", [`${KIT}src/Node_Modules/y.js`]: "" };
		const { refused } = await gate(checkout(files), ["command-shadows"], []);
		expect([...refused].sort()).toEqual([
			"packages/kit-<reserved>/src/Node_Modules/y.js (file)",
			"packages/plan-<reserved>/node_modules/x/index.js (file)",
		]);
	});

	it("is no link in another lockfile than the root's", async () => {
		const files = { "docs/pnpm-lock.yaml": lockfile(linked()) };
		const refused = Array.from(LINK, (line) => `docs/${line}`);
		expect((await gate(checkout(files), ["tree-rules"])).refused).toEqual(refused);
	});
});

describe("what a pinned file leads to", () => {
	const refusals = async (listed: Listed, pins: readonly PinnedFile[] = PINS): Promise<string[]> =>
		[...(await gate(listed, ["pinned-files"], pins)).refused].sort();
	const plan = (file: string, kind: string): string => `packages/plan-<reserved>/${file} (${kind})`;
	const STATE = `${PLAN}src/state.ts`;
	const APART = `${PLAN}src/apart.ts`;

	it.each<[string, string, readonly string[]]>([
		[
			"an import() of a name it computes",
			"export const load = (name: string): Promise<unknown> => import(name);\n",
			[plan("src/state.ts", "unsupported")],
		],
		[
			"a reserved package by its name",
			`export { slot } from "${SLOT_NAME}/index";\n`,
			[plan("src/state.ts", "reserved")],
		],
		[
			"a reserved path outside the allowed folders",
			`export { x } from "../../../packages/x-${w}/x.ts";\n`,
			[plan("src/state.ts", "reserved"), "packages/x-<reserved>/x.ts (reserved)"],
		],
		[
			"a path outside the checkout",
			'export { x } from "../../../../outside/x.ts";\n',
			[plan("src/state.ts", "outside")],
		],
		["a text it can't read", "export const state = 1;\0\n", [plan("src/state.ts", "unreadable")]],
		[
			"a module it can't read to its end",
			"export const state = `1;\n",
			[plan("src/state.ts", "unparsable")],
		],
	])(
		"is read as ordinary code is, and nothing it doesn't lead to: %s",
		async (_label, text, refused) => {
			const listed = checkout({ [APART]: text });
			const apart = await gate(listed, ["pinned-files"]);
			expect([apart.refused, apart.held.includes(scrub(APART))]).toEqual([[], false]);
			listed.repo.write(STATE, text);
			expect(await refusals(listed)).toEqual(refused);
		},
	);

	it("is a listed file, below no link", async () => {
		const listed = checkout({ [STATE]: 'export { gen } from "./gen/gen.ts";\n' });
		listed.repo.write(`${PLAN}src/gen/gen.ts`, "export const gen = 1;\n");
		expect(await refusals(listed)).toEqual([plan("src/gen/gen.ts", "unlisted")]);
		rmSync(path.join(listed.repo.dir, `${PLAN}src/gen`), { recursive: true });
		listed.repo.write("docs/gen/gen.ts", "export const gen = 1;\n");
		listed.repo.link(`${PLAN}src/gen`, "docs/gen", "junction");
		expect(await refusals(listed)).toEqual([
			plan("src/gen", "link"),
			plan("src/gen/gen.ts", "link"),
		]);
	});

	it("goes on into another reserved package by its path", async () => {
		const listed = checkout({ [STATE]: `export { kit } from "../../kit-${w}/src/kit.ts";\n` });
		const run = await gate(listed, ["pinned-files"]);
		expect([run.refused, run.held.filter((rel) => rel.startsWith("packages/kit-"))]).toEqual([
			[],
			["packages/kit-<reserved>/package.json", "packages/kit-<reserved>/src/kit.ts"],
		]);
		listed.repo.write(`${KIT}src/kit.ts`, "export const load = (name: string) => import(name);\n");
		expect(await refusals(listed)).toEqual(["packages/kit-<reserved>/src/kit.ts (unsupported)"]);
	});

	it("starts at a file the package's exports map gives for what it imports", async () => {
		for (const text of [
			loader(`${NAME}/gone`),
			`${PLAN_TEXT}\n${loader(`${NAME}/gone`, "loadGone")}`,
		]) {
			const listed = checkout({ [PLAN_FILE]: text });
			expect(await refusals(listed, [planPin(PLAN_FILE, text), slotPin()])).toEqual([
				plan("package.json", "unsupported"),
			]);
		}
	});

	it("starts at the one TypeScript module that map gives, by a pattern or a key of its own", async () => {
		const source = (exports: unknown): Listed =>
			checkout({
				[`${PLAN}package.json`]: manifest(NAME, { exports }),
				[APART]: "export const load = (name: string): Promise<unknown> => import(name);\n",
				...Object.fromEntries(
					[".js", ".mjs", ".d.ts", ""].map((end) => [`${PLAN}src/compose${end}`, ""]),
				),
			});
		for (const exports of [
			{ "./*": "./src/*.ts" },
			{ "./compose": "./src/compose.ts", "./apart": "./src/apart.ts" },
			{ "./compose": { default: "./src/compose.ts" } },
		]) {
			expect([exports, await refusals(source(exports))]).toEqual([exports, []]);
		}
		for (const target of [
			"./src/*.js",
			"./src/*.mjs",
			"./src/*.d.ts",
			"./src/*",
			"./dist/*.ts",
			"../*.ts",
			{ types: "./src/*.d.ts", default: "./src/*.ts" },
			{ types: "./src/*.ts", default: "./dist/*.js" },
		]) {
			expect([target, await refusals(source({ "./*": target }))]).toEqual([
				target,
				[plan("package.json", "unsupported")],
			]);
		}
	});

	it("takes no file for one a build makes in a reserved package", async () => {
		const listed = checkout({
			[`${KIT}package.json`]: manifest(`@x/kit-${w}`, { scripts: { build: "x" } }),
			[STATE]: `export { gen } from "../../kit-${w}/dist/gen.js";\n`,
		});
		listed.repo.write(`${KIT}dist/gen.js`, "export const gen = 1;\n");
		expect(await refusals(listed)).toEqual(["packages/kit-<reserved>/dist/gen.js (unlisted)"]);
	});

	it("is read whole where a folder is left to a later review", async () => {
		const computed = "export const load = (name: string): Promise<unknown> => import(name);\n";
		const later = { "tools/verify/unreviewed-folders.json": json(["packages"]) };
		const ordinary = {
			[STATE]: 'export { load } from "../../a/src/load.ts";\n',
			"packages/a/package.json": json({ name: "a" }),
			"packages/a/src/load.ts": computed,
		};
		expect(await refusals(checkout({ ...later, ...ordinary }))).toEqual([]);
		expect(await refusals(checkout({ ...later, [STATE]: computed }))).toEqual([
			plan("src/state.ts", "unsupported"),
		]);
	});

	it("is the pages and stylesheets its code names too, and what they name", async () => {
		const listed = checkout({
			[STATE]:
				'import "./state.css";\n\nexport const page = new URL("./page.html", import.meta.url);\n',
			[`${PLAN}src/state.css`]: '@import url("./more.css");\n',
			[`${PLAN}src/more.css`]: '@import url("../../../../outside.css");\n',
			[`${PLAN}src/page.html`]: '<script type="module" src="./page.ts"></script>\n',
			[`${PLAN}src/page.ts`]: "export const load = (name: string) => import(name);\n",
		});
		expect(await refusals(listed)).toEqual([
			plan("src/more.css", "outside"),
			plan("src/page.ts", "unsupported"),
		]);
	});

	it("holds the configs and the files loaded by name on the way up to the package's folder", async () => {
		const listed = checkout();
		const { repo } = listed;
		for (const field of ["imports", "browser"]) {
			repo.write(`${PLAN}package.json`, manifest(NAME, { [field]: { "#x": "./src/state.ts" } }));
			expect(await refusals(listed)).toEqual([plan("package.json", "unsupported")]);
		}
		repo.write(`${PLAN}package.json`, manifest(NAME));
		repo.write(`${PLAN}tsconfig.json`, json({ extends: "../../../outside.json" }));
		expect(await refusals(listed)).toEqual([plan("tsconfig.json", "outside")]);
		repo.write(`${PLAN}tsconfig.json`, RESERVED[`${PLAN}tsconfig.json`] ?? "");
		// None in a folder nothing leads to.
		const names = [".ENV", "babel.config.js", "postcss.config.js"];
		for (const name of names) repo.write(`${PLAN}src/other/${name}`, "");
		expect(await refusals(listed)).toEqual([]);
		for (const name of names) repo.write(`${PLAN}src/${name}`, "");
		repo.write(`${PLAN}src/node_modules/x/index.js`, "");
		expect(await refusals(listed)).toEqual([
			plan("package.json", "unsupported"),
			plan("src/.ENV", "file"),
			plan("src/babel.config.js", "file"),
			plan("src/node_modules", "dir"),
			plan("src/postcss.config.js", "file"),
		]);
		const nested = checkout({
			[`${PLAN}src/tsconfig.json`]: json({ extends: "../../../../outside.json" }),
			[`${PLAN}src/package.json`]: json({ imports: { "#x": "./x.ts" } }),
		});
		expect(await refusals(nested)).toEqual([
			plan("src/package.json", "unsupported"),
			plan("src/tsconfig.json", "outside"),
		]);
	});

	it("may give a name another file by its tsconfig's paths for a declaration file alone", async () => {
		const project = (target: string): string =>
			json({ compilerOptions: { noEmit: true, paths: { x: [target] } }, include: ["src"] });
		const listed = checkout({ [`${PLAN}src/x.d.ts`]: "export {};\n" });
		const { repo } = listed;
		repo.write(`${PLAN}tsconfig.json`, project("./src/x.d.ts"));
		expect(await refusals(listed)).toEqual([]);
		repo.write(`${PLAN}tsconfig.json`, project("./src/apart.ts"));
		expect(await refusals(listed)).toEqual([plan("tsconfig.json", "unsupported")]);
		const extending = checkout({
			[`${PLAN}tsconfig.json`]: json({ extends: "./tsconfig.base.json", include: ["src"] }),
			[`${PLAN}tsconfig.base.json`]: project("./src/apart.ts"),
		});
		expect(await refusals(extending)).toEqual([plan("tsconfig.base.json", "unsupported")]);
	});
});
