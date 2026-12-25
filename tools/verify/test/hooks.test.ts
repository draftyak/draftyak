import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { scriptCommands } from "../lib/gate.ts";
import {
	ALLOWED_ROOT_SCRIPTS,
	BIN_COMMANDS,
	checkInstallInputs,
	hookKey,
	INSTALL_HOOKS,
	INSTALL_RULES,
	type InstallDeps,
	type InstallRule,
	ordinaryHookKey,
	shadowsCommand,
	workspaceProblem,
} from "../lib/hooks.ts";
import { runtimeSpecifiers } from "../lib/imports.ts";
import {
	type Listing,
	listCheckout,
	lockfileProblems,
	packageDirs,
	packageInputs,
	regularListed,
	toolPin,
} from "../lib/listing.ts";
import { Checkout, type FsOps, nodeFs } from "../lib/safe-fs.ts";
import {
	APPROVED_PACKAGE_MANAGER,
	approvedManager,
	approvedWorkspace,
	repeatedKey,
} from "../lib/workspace-policy.ts";
import {
	canLink,
	type LibraryChange,
	mutatedLibrary,
	ownPackageManager,
	ownRepo,
	readerSpy,
	scrub,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// The hook rules and the pre-install check's inputs, on synthetic checkouts: a root and three
// package folders, one of them an allowed root given to the Checkout. The listing comes from the
// temp repository's own git, as the real listing would; the package folders are given.
const verify = path.resolve(import.meta.dirname, "..");
const WORKSPACE = readFileSync(path.resolve(verify, "..", "..", "pnpm-workspace.yaml"), "utf8");

const manifest = (scripts: Record<string, string>, more: Record<string, unknown> = {}): string =>
	`${JSON.stringify({ private: true, ...more, scripts }, null, 2)}\n`;
// The root manifest's pnpm pin, as the repository's own root manifest has it.
const PINNED = { packageManager: ownPackageManager };

// The allowed root's script names, exactly as the contract has them.
const CONTRACT = { typecheck: "x", test: "x", "test:heavy": "x", "test:live": "x" };
// Its package's name, which must hold a reserved word, and its manifest with these scripts.
const HELD_NAME = `@x/held-${word()}`;
const held = (scripts: Record<string, string>): string => manifest(scripts, { name: HELD_NAME });
const reservedName = (name: string): boolean => reservedWord.test(name);

const BASE: Readonly<Record<string, string>> = {
	"package.json": manifest({ build: "x", test: "x", preview: "x" }, PINNED),
	"pnpm-workspace.yaml": WORKSPACE,
	"spikes/alpha/package.json": manifest({ test: "x", typecheck: "x", postcss: "x", prettier: "x" }),
	"spikes/held/package.json": held(CONTRACT),
	"tools/beta/package.json": manifest({}),
};
const DIRS = ["spikes/alpha", "spikes/held", "tools/beta"];
const ALLOWED = ["spikes/held/"];

interface Change {
	// Files written over the base checkout before its commit.
	readonly files?: Readonly<Record<string, string>>;
	// Files written after the commit, which git doesn't track.
	readonly untracked?: Readonly<Record<string, string>>;
	// Patterns git ignores, so their files aren't listed.
	readonly ignore?: readonly string[];
	readonly refused?: ReturnType<InstallDeps["packageDirs"]>["refused"];
}

const repos: TempRepo[] = [];
afterAll(() => {
	for (const repo of repos) repo.remove();
});

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const foldsCase = process.platform === "win32" || process.platform === "darwin";
const windows = process.platform === "win32";

const records = (text: string): string[] => text.split("\0").filter(Boolean);

function listingOf(repo: TempRepo): Listing {
	const entries = records(repo.git("ls-files", "-s", "-z")).map((record) => {
		const [meta = "", file = ""] = record.split("\t");
		return { mode: meta.split(" ")[0] ?? "", path: file };
	});
	const untracked = records(repo.git("ls-files", "-o", "--exclude-standard", "-z"));
	return { root: repo.dir, entries, untracked };
}

function setUp(change: Change = {}) {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries({ ...BASE, ...change.files })) repo.write(file, text);
	if (change.ignore !== undefined) repo.ignore(...change.ignore);
	repo.commit();
	for (const [file, text] of Object.entries(change.untracked ?? {})) repo.write(file, text);
	const deps: InstallDeps = {
		packageDirs: () => ({ dirs: DIRS, refused: change.refused ?? [] }),
		approvedWorkspace,
		listed: regularListed,
		packageInputs,
		repeatedKey,
		lockfileProblems,
		pinnedLinks: () => [],
		approvedManager,
		toolPin,
		reservedName,
	};
	const checkout = new Checkout(repo.dir, undefined, { allowedRoots: ALLOWED });
	return { repo, checkout, listing: listingOf(repo), deps };
}

const PASSED =
	"pre-install check: 4 manifest(s) and the workspace file checked; no install hook found";
const STOPPED =
	"pre-install check: stopped before anything was installed; don't run the install, send this log's path to the reserved files' maintainer";

// One fixture per rule that only that rule refuses, with the count line it prints.
const FIXTURES: Readonly<Record<InstallRule, readonly [Change, string]>> = {
	"workspace-file": [
		{ files: { "pnpm-workspace.yaml": `${WORKSPACE}enablePrePostScripts: true\n` } },
		"pre-install check: the workspace file isn't a listed regular file in the approved form",
	],
	"workspace-files": [
		{ files: { "spikes/alpha/pnpm-workspace.yaml": "packages: []\n" } },
		"pre-install check: 1 pnpm-workspace path(s) other than the root's workspace file, in the root, a package folder or a folder above one; pnpm started below one takes its settings",
	],
	"no-npmrc": [
		{ files: { ".npmrc": "ignore-scripts=false\n" } },
		"pre-install check: 1 .npmrc path(s) in the root, a package folder or a folder above one; pnpm reads its settings from them",
	],
	"no-pnpmfile": [
		{ files: { ".pnpmfile.cjs": "module.exports = {};\n" } },
		"pre-install check: 1 .pnpmfile path(s) in the root, a package folder or a folder above one; pnpm loads them on every command it runs, an install among them",
	],
	"no-binding-gyp": [
		{ files: { "spikes/alpha/binding.gyp": "{}\n" } },
		"pre-install check: 1 binding.gyp path(s) in the root or a package folder; an install builds them",
	],
	"turbo-configs": [
		{ files: { "spikes/alpha/turbo.jsonc": "{}\n" } },
		"pre-install check: 1 turbo config or cache path(s) in the root or a package folder aren't a listed regular turbo.json, or are another turbo config name or a listed path in the root's .turbo folder, which holds turbo's cache",
	],
	"tool-configs": [
		{ files: { "tools/beta/postcss.config.js": "module.exports = {};\n" } },
		"pre-install check: 1 tsconfig, PostCSS, Babel, browserslist, Biome or node_modules path(s) in the root, a package folder or a folder above one aren't a listed regular file, or are a PostCSS, Babel or browserslist config or a node_modules entry in a folder above a package folder",
	],
	"package-manager": [
		{
			files: {
				"package.json": manifest({ build: "x", test: "x" }, { packageManager: "pnpm@9.15.0" }),
			},
		},
		"pre-install check: the root manifest doesn't pin the approved pnpm once, in packageManager and in devEngines.packageManager where set",
	],
	"tool-pins": [
		{
			files: {
				"package.json": manifest(
					{ build: "x" },
					{ ...PINNED, devDependencies: { turbo: "2.11.9" } },
				),
			},
		},
		"pre-install check: the root manifest gives turbo or @biomejs/biome a spec other than its reviewed registry version, or holds a dependency field that isn't an object; the launchers start the binaries those packages install",
	],
	lockfile: [
		{
			files: {
				"pnpm-lock.yaml": [
					"lockfileVersion: '9.0'",
					"settings:",
					"  autoInstallPeers: true",
					"  excludeLinksFromLockfile: false",
					"importers:",
					"  spikes/alpha:",
					"    dependencies:",
					"      x:",
					"        specifier: 1.0.0",
					"        version: link:../../../outside",
					"",
				].join("\n"),
			},
		},
		"pre-install check: 1 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root",
	],
	manifests: [
		{ refused: [{ rel: "spikes/gamma", kind: "unlisted" }] },
		"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read",
	],
	"no-pnpm-field": [
		{
			files: {
				"package.json": manifest({ test: "x" }, { ...PINNED, pnpm: { onlyBuiltDependencies: [] } }),
			},
		},
		"pre-install check: 1 manifest(s) have a pnpm field, whose settings can change what an install runs",
	],
	"bin-names": [
		{ files: { "tools/beta/package.json": manifest({}, { bin: { node: "./node.js" } }) } },
		"pre-install check: 1 bin name(s) in 1 manifest(s) are named for a command a gated route or a tool it starts runs by name, which pnpm links ahead of it on the PATH of every script, or are given in a form this check doesn't read",
	],
	"ordinary-hooks": [
		{ files: { "spikes/alpha/package.json": manifest({ test: "x", postinstall: "x" }) } },
		"pre-install check: 1 install hook script(s) in 1 manifest(s)",
	],
	"allowed-root-scripts": [
		{
			files: {
				"spikes/held/package.json": held({
					typecheck: "x",
					test: "x",
					"test:heavy": "x",
					"test:device": "x",
				}),
			},
		},
		"pre-install check: 2 script name(s) in 1 allowed root manifest(s) are install hooks, missing from its contract or not on it",
	],
	"allowed-root-names": [
		{ files: { "spikes/held/package.json": manifest(CONTRACT) } },
		"pre-install check: 1 allowed root manifest(s) don't name their package with a reserved word, so an ordinary one could depend on it by a plain name",
	],
};

describe("the hook names", () => {
	it("keeps the install hook list and hookKey as the proof's wiring rule had them", () => {
		expect(INSTALL_HOOKS).toEqual([
			...["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"],
			"dependencies",
		]);
		const refused = [...INSTALL_HOOKS, "pretest", "posttest", "preview", "postcss", "prettier"];
		for (const key of [...refused, "pnpm:devPreinstall", "pnpm:x"]) {
			expect([key, hookKey(key)]).toEqual([key, true]);
		}
		for (const key of ["test", "test:heavy", "typecheck", "build", "lint", "Prepare", "xprepare"]) {
			expect([key, hookKey(key)]).toEqual([key, false]);
		}
	});

	it("refuses only install and prepare hooks and pnpm: hooks in ordinary manifests", () => {
		for (const key of ["preview", "postcss", "prettier", "pretest", "posttest", "test", "build"]) {
			expect([key, ordinaryHookKey(key)]).toEqual([key, false]);
		}
		const refused = ["preinstall", "install", "postinstall", "prepare", "pnpm:devPreinstall"];
		for (const key of [...refused, ...INSTALL_HOOKS]) {
			expect([key, ordinaryHookKey(key)]).toEqual([key, true]);
		}
	});

	it("holds the allowed root to exactly the kit's own script names, none of them a hook", () => {
		expect(ALLOWED_ROOT_SCRIPTS).toEqual(["typecheck", "test", "test:heavy", "test:live"]);
		expect(ALLOWED_ROOT_SCRIPTS.some(hookKey)).toBe(false);
		expect(new Set(ALLOWED_ROOT_SCRIPTS).size).toBe(ALLOWED_ROOT_SCRIPTS.length);
		expect(Object.keys(CONTRACT)).toEqual(ALLOWED_ROOT_SCRIPTS);
	});

	it("loads nothing at runtime, so the proof's and the pre-install check's start sets hold", () => {
		const text = readFileSync(path.join(verify, "lib", "hooks.ts"), "utf8");
		expect(runtimeSpecifiers(text)).toEqual([]);
	});
});

describe("the pre-install inputs", () => {
	it("pins the rules whole, in the order their lines print", () => {
		expect(INSTALL_RULES).toEqual([
			...["workspace-file", "workspace-files", "no-npmrc", "no-pnpmfile", "no-binding-gyp"],
			...["turbo-configs", "tool-configs", "package-manager", "tool-pins", "lockfile"],
			"manifests",
			"no-pnpm-field",
			"bin-names",
			"ordinary-hooks",
			"allowed-root-scripts",
			"allowed-root-names",
		]);
	});

	it("passes an inert checkout with one count line, names or not", () => {
		const { checkout, listing, deps } = setUp();
		for (const names of [false, true]) {
			expect(checkInstallInputs({ checkout, listing, names }, deps)).toEqual({
				ok: true,
				lines: [PASSED],
			});
		}
	});

	it.each(INSTALL_RULES)(
		"refuses the %s fixture, and lets it through without that rule",
		(rule) => {
			const [change, line] = FIXTURES[rule];
			const { checkout, listing, deps } = setUp(change);
			expect(checkInstallInputs({ checkout, listing }, deps)).toEqual({
				ok: false,
				lines: [line, STOPPED],
			});
			const others = INSTALL_RULES.filter((other) => other !== rule);
			expect(checkInstallInputs({ checkout, listing, rules: others }, deps)).toEqual({
				ok: true,
				lines: [PASSED],
			});
		},
	);

	// JSON.parse keeps a repeated key's last value: an install that read the first scripts object
	// would run its postinstall, which the last one hides.
	const TWICE =
		'{ "private": true, "scripts": { "postinstall": "x" }, "scripts": { "test": "x" } }\n';
	const ESCAPED =
		'{ "private": true, "scripts": { "postinstall": "x" }, "scr\\u0069pts": { "test": "x" } }\n';
	const unread = (rel: string): string =>
		`pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: ${rel}`;

	it("refuses a manifest whose scripts key appears twice, the first one holding a postinstall", () => {
		for (const text of [TWICE, ESCAPED]) {
			for (const rel of ["spikes/alpha/package.json", "spikes/held/package.json"]) {
				const { checkout, listing, deps } = setUp({ files: { [rel]: text } });
				const result = checkInstallInputs({ checkout, listing, names: true }, deps);
				expect([rel, result.lines]).toEqual([rel, [unread(rel), STOPPED]]);
			}
		}
	});

	it("the same test in a copy whose readManifest skips repeatedKey", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/hooks.ts",
				from: 'if (text === "unreadable" || repeated(text)) return null;',
				to: 'if (text === "unreadable") return null;',
			},
		]);
		const hooks = (await import(
			at("tools/verify/lib/hooks.ts")
		)) as typeof import("../lib/hooks.ts");
		const { checkout, listing, deps } = setUp({ files: { "spikes/alpha/package.json": TWICE } });
		expect(hooks.checkInstallInputs({ checkout, listing }, deps).lines).toEqual([PASSED]);
	});

	it("finds a key twice in one object once JSON decodes its escapes, and no key in two objects", () => {
		const twice = [
			'{"a":1,"a":2}',
			'{"a":1,"\\u0061":2}',
			'{"a" : 1, "a"\n:2}',
			'{"a":{"b":1},"c":{"b":2,"b":3}}',
			'{"a":[{"b":1,"b":2}]}',
			'{"a\\"b":1,"a\\"b":2}',
			'{"a":1,"\\x":2}',
		];
		const once = [
			'{"a":1}',
			'{"a":{"b":1},"c":{"b":2}}',
			'[{"a":1},{"a":2}]',
			'{"a":"b","c":"a","d":["a","a"]}',
			'{"a":{"a":1}}',
		];
		for (const text of twice) expect([text, repeatedKey(text)]).toEqual([text, true]);
		for (const text of once) expect([text, repeatedKey(text)]).toEqual([text, false]);
	});

	// Corepack and pnpm start the package manager the root manifest names: only the approved pnpm,
	// named once, passes.
	const PIN_REFUSED: readonly (readonly [string, string])[] = [
		["a later patch", '{ "packageManager": "pnpm@11.28.7" }'],
		["an older major", '{ "packageManager": "pnpm@9.15.0" }'],
		["an integrity suffix", '{ "packageManager": "pnpm@11.28.6+sha512.0123abcd" }'],
		["npm", '{ "packageManager": "npm@11.6.2" }'],
		["yarn", '{ "packageManager": "yarn@4.5.0" }'],
		["no pin", '{ "name": "x" }'],
		["a second key", '{ "packageManager": "pnpm@9.15.0", "packageManager": "pnpm@11.28.6" }'],
		[
			"a second key spelled with an escape",
			'{ "packageManager": "pnpm@9.15.0", "packageM\\u0061nager": "pnpm@11.28.6" }',
		],
		[
			"devEngines.runtime",
			'{ "packageManager": "pnpm@11.28.6", "devEngines": { "runtime": { "name": "node", "version": "26.5.1" } } }',
		],
		[
			"devEngines.runtime beside the pin",
			'{ "packageManager": "pnpm@11.28.6", "devEngines": { "packageManager": { "name": "pnpm", "version": "11.28.6" }, "runtime": { "name": "node", "version": "26.5.1" } } }',
		],
		[
			"devEngines naming another pnpm",
			'{ "packageManager": "pnpm@11.28.6", "devEngines": { "packageManager": { "name": "pnpm", "version": "11.28.7" } } }',
		],
		[
			"devEngines with onFail",
			'{ "packageManager": "pnpm@11.28.6", "devEngines": { "packageManager": { "name": "pnpm", "version": "11.28.6", "onFail": "ignore" } } }',
		],
		[
			"devEngines naming a list",
			'{ "packageManager": "pnpm@11.28.6", "devEngines": { "packageManager": [{ "name": "pnpm", "version": "11.28.6" }] } }',
		],
		["devEngines null", '{ "packageManager": "pnpm@11.28.6", "devEngines": null }'],
		["a number", '{ "packageManager": 11.28 }'],
		["no JSON object", '["pnpm@11.28.6"]'],
		["no JSON", '{ "packageManager": "pnpm@11.28.6"'],
	];
	const PIN_PASSED: readonly string[] = [
		'{ "packageManager": "pnpm@11.28.6" }',
		'{ "packageManager": "pnpm@11.28.6", "devEngines": { "packageManager": { "name": "pnpm", "version": "11.28.6" } } }',
	];

	it("approves only pnpm@11.28.6, once, with devEngines.packageManager naming the same pnpm or no devEngines", () => {
		for (const [label, text] of PIN_REFUSED) {
			expect([label, approvedManager(text)]).toEqual([label, false]);
		}
		for (const text of PIN_PASSED) expect([text, approvedManager(text)]).toEqual([text, true]);
		// The repository's own root manifest holds the pin, so a bump that moves one alone fails here.
		expect(APPROVED_PACKAGE_MANAGER).toBe(ownPackageManager);
		const own = readFileSync(path.resolve(verify, "..", "..", "package.json"), "utf8");
		expect(approvedManager(own)).toBe(true);
	});

	it("the unit test in a copy that takes any pnpm 11 release", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/workspace-policy.ts",
				from: "if (manifest.packageManager !== APPROVED_PACKAGE_MANAGER) return false;",
				to: "if (!/^pnpm@11\\.\\d+\\.\\d+$/.test(String(manifest.packageManager))) return false;",
			},
		]);
		const policy = (await import(
			at("tools/verify/lib/workspace-policy.ts")
		)) as typeof import("../lib/workspace-policy.ts");
		expect(policy.approvedManager('{ "packageManager": "pnpm@11.28.7" }')).toBe(true);
		expect(policy.approvedManager('{ "packageManager": "pnpm@9.15.0" }')).toBe(false);
	});

	// The pre-install check takes the package names from the manifests it reads, the allowed root's
	// never, so a link into it is refused.
	it("passes a lockfile that links each workspace package under its own name, and refuses one under another name, as the gate does", () => {
		const lock = (name: string, target: string): string =>
			[
				"lockfileVersion: '9.0'",
				"settings:",
				"  autoInstallPeers: true",
				"  excludeLinksFromLockfile: false",
				"importers:",
				"  spikes/alpha:",
				"    dependencies:",
				`      '${name}':`,
				"        specifier: workspace:*",
				`        version: link:${target}`,
				"",
			].join("\n");
		const beta = { "tools/beta/package.json": manifest({}, { name: "@x/beta" }) };
		const run = (files: Readonly<Record<string, string>>) => {
			const { checkout, listing, deps } = setUp({ files: { ...beta, ...files } });
			return checkInstallInputs({ checkout, listing, names: true }, deps).lines;
		};
		const refused = [
			"pre-install check: 1 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root: pnpm-lock.yaml",
			STOPPED,
		];
		expect(run({ "pnpm-lock.yaml": lock("@x/beta", "../../tools/beta") })).toEqual([PASSED]);
		expect(run({ "pnpm-lock.yaml": lock("@x/alias", "../../tools/beta") })).toEqual(refused);
		expect(run({ "pnpm-lock.yaml": lock(HELD_NAME, "../held") })).toEqual(refused);
	});

	it("refuses a pnpm field in a package folder's manifest before an install", () => {
		const alpha = manifest({ test: "x" }, { pnpm: {} });
		const { checkout, listing, deps } = setUp({ files: { "spikes/alpha/package.json": alpha } });
		expect(checkInstallInputs({ checkout, listing, names: true }, deps)).toEqual({
			ok: false,
			lines: [
				"pre-install check: 1 manifest(s) have a pnpm field, whose settings can change what an install runs: spikes/alpha/package.json",
				STOPPED,
			],
		});
	});

	it("counts an untracked manifest that git doesn't ignore as listed", () => {
		const { repo, checkout, deps } = setUp();
		repo.write("spikes/delta/package.json", manifest({ test: "x" }));
		const listing = listingOf(repo);
		expect(listing.untracked).toEqual(["spikes/delta/package.json"]);
		const dirs = [...DIRS, "spikes/delta"];
		const result = checkInstallInputs(
			{ checkout, listing },
			{ ...deps, packageDirs: () => ({ dirs, refused: [] }) },
		);
		expect(result.lines).toEqual([
			"pre-install check: 5 manifest(s) and the workspace file checked; no install hook found",
		]);
	});

	// spikes/alpha, committed, then renamed on disk to spikes/Alpha, which the package scan finds as
	// the disk spells it. Where the platform folds case that is the same folder; elsewhere the
	// renamed folder is ignored, the index's paths are missing, and both checks refuse it.
	const renamed = (): ReturnType<typeof setUp> => {
		const found = setUp();
		const at = (name: string): string => path.join(found.repo.dir, "spikes", name);
		renameSync(at("alpha"), at("Alpha"));
		found.repo.ignore("/spikes/Alpha/");
		return { ...found, listing: listingOf(found.repo) };
	};
	const RENAMED =
		"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: spikes/Alpha/package.json";

	it("passes a package folder spelled on disk in another case, as the gate does", () => {
		const { checkout, listing, deps } = renamed();
		expect(packageDirs(checkout, listing).dirs.includes("spikes/Alpha")).toBe(foldsCase);
		const result = checkInstallInputs({ checkout, listing, names: true }, { ...deps, packageDirs });
		expect(result.lines).toEqual(foldsCase ? [PASSED] : [RENAMED, STOPPED]);
	});

	it("the same test in a copy with the exact set back", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/listing.ts",
				from: "const listed = new Set(paths.map((rel) => fold(rel)));",
				to: "const listed = new Set(paths);",
			},
			{
				file: "tools/verify/lib/listing.ts",
				from: "return (rel) => listed.has(fold(rel));",
				to: "return (rel) => listed.has(rel);",
			},
		]);
		const hooks = (await import(
			at("tools/verify/lib/hooks.ts")
		)) as typeof import("../lib/hooks.ts");
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		const safe = (await import(
			at("tools/verify/lib/safe-fs.ts")
		)) as typeof import("../lib/safe-fs.ts");
		const policy = (await import(
			at("tools/verify/lib/workspace-policy.ts")
		)) as typeof import("../lib/workspace-policy.ts");
		const { repo, listing } = renamed();
		const checkout = new safe.Checkout(repo.dir, undefined, { allowedRoots: ALLOWED });
		const deps = {
			packageDirs: lib.packageDirs,
			approvedWorkspace: policy.approvedWorkspace,
			listed: lib.regularListed,
			packageInputs: lib.packageInputs,
			repeatedKey: policy.repeatedKey,
			lockfileProblems: lib.lockfileProblems,
			pinnedLinks: () => [],
			approvedManager: policy.approvedManager,
			toolPin: lib.toolPin,
			reservedName,
		};
		const result = hooks.checkInstallInputs({ checkout, listing, names: true }, deps);
		expect(result.lines).toEqual([RENAMED, STOPPED]);
	});

	// A package folder whose listing fails as access denied, which pnpm's search can't list either.
	const unlisted = (repo: TempRepo): FsOps => ({
		...nodeFs,
		readdir: (dir) => {
			if (path.relative(repo.dir, dir).split(path.sep).join("/") === "tools/gamma") {
				throw Object.assign(new Error("injected failure"), { code: "EACCES" });
			}
			return nodeFs.readdir(dir);
		},
	});
	const gamma = { files: { "tools/gamma/package.json": manifest({ postinstall: "x" }) } };
	const UNLISTED =
		"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: tools/gamma/package.json";

	it("refuses the manifest of a package folder it can't list, whose script names it can't show", () => {
		const { repo, listing, deps } = setUp(gamma);
		const checkout = new Checkout(repo.dir, unlisted(repo), { allowedRoots: ALLOWED });
		const result = checkInstallInputs({ checkout, listing, names: true }, { ...deps, packageDirs });
		expect(result.lines).toEqual([UNLISTED, STOPPED]);
	});

	it("the same test in a copy that takes a folder's manifest only from its listing", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/listing.ts",
				from: 'MANIFESTS.filter((name) => walked !== "dir" || spelled.has(name))',
				to: "MANIFESTS.filter((name) => spelled.has(name))",
			},
		]);
		const hooks = (await import(
			at("tools/verify/lib/hooks.ts")
		)) as typeof import("../lib/hooks.ts");
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		const safe = (await import(
			at("tools/verify/lib/safe-fs.ts")
		)) as typeof import("../lib/safe-fs.ts");
		const policy = (await import(
			at("tools/verify/lib/workspace-policy.ts")
		)) as typeof import("../lib/workspace-policy.ts");
		const { repo, listing } = setUp(gamma);
		const checkout = new safe.Checkout(repo.dir, unlisted(repo), { allowedRoots: ALLOWED });
		const deps = {
			packageDirs: lib.packageDirs,
			approvedWorkspace: policy.approvedWorkspace,
			listed: lib.regularListed,
			packageInputs: lib.packageInputs,
			repeatedKey: policy.repeatedKey,
			lockfileProblems: lib.lockfileProblems,
			pinnedLinks: () => [],
			approvedManager: policy.approvedManager,
			toolPin: lib.toolPin,
			reservedName,
		};
		const result = hooks.checkInstallInputs({ checkout, listing, names: true }, deps);
		expect(result.lines).toEqual([PASSED]);
	});

	it("refuses an ignored manifest or workspace file without opening it", () => {
		const ignored = ["package.json", "pnpm-workspace.yaml"];
		const { repo, listing, deps } = setUp({ ignore: ignored.map((file) => `/${file}`) });
		expect(listing.entries.map((entry) => entry.path)).not.toContain("package.json");
		const spy = readerSpy(repo.dir, (rel) => ignored.includes(rel));
		const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: ALLOWED });
		const result = checkInstallInputs({ checkout, listing, names: true }, deps);
		expect([spy.refused, spy.opens.filter((rel) => ignored.includes(rel))]).toEqual([[], []]);
		expect(result.lines).toEqual([
			"pre-install check: the workspace file isn't a listed regular file in the approved form: pnpm-workspace.yaml",
			"pre-install check: the root manifest doesn't pin the approved pnpm once, in packageManager and in devEngines.packageManager where set: package.json",
			"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: package.json",
			STOPPED,
		]);
	});

	it("says why the workspace file fails the rule the gate shares, opening only a listed regular file", () => {
		const answer = (change: Change, edit: (repo: TempRepo) => void = () => {}) => {
			const { repo } = setUp(change);
			edit(repo);
			const spy = readerSpy(repo.dir);
			const checkout = new Checkout(repo.dir, spy.fs, { allowedRoots: ALLOWED });
			const problem = workspaceProblem(checkout, regularListed(listingOf(repo)), approvedWorkspace);
			return [problem, spy.opens.includes("pnpm-workspace.yaml")];
		};
		const extra = { "pnpm-workspace.yaml": `${WORKSPACE}scriptShell: ./shell.cmd\n` };
		const gone = (repo: TempRepo): void => rmSync(path.join(repo.dir, "pnpm-workspace.yaml"));
		expect(answer({})).toEqual([null, true]);
		expect(answer({ files: extra })).toEqual(["unapproved", true]);
		expect(answer({ ignore: ["/pnpm-workspace.yaml"] })).toEqual(["unlisted", false]);
		expect(answer({}, gone)).toEqual(["missing", false]);
		const folder = (repo: TempRepo): void => {
			gone(repo);
			mkdirSync(path.join(repo.dir, "pnpm-workspace.yaml"));
		};
		expect(answer({}, folder)).toEqual(["dir", false]);
	});

	it("refuses .npmrc, binding.gyp and pnpmfile paths of any kind, in the root and each package folder", () => {
		const { checkout, listing, deps } = setUp({
			files: {
				".npmrc/x": "x",
				"spikes/alpha/.npmrc": "x",
				"spikes/held/.npmrc": "x",
				".pnpmfile.mjs": "export default {};\n",
				"binding.gyp": "{}\n",
				"tools/beta/binding.gyp/x": "x",
			},
		});
		expect(checkInstallInputs({ checkout, listing, names: true }, deps).lines).toEqual([
			"pre-install check: 3 .npmrc path(s) in the root, a package folder or a folder above one; pnpm reads its settings from them: .npmrc, spikes/alpha/.npmrc, spikes/held/.npmrc",
			"pre-install check: 1 .pnpmfile path(s) in the root, a package folder or a folder above one; pnpm loads them on every command it runs, an install among them: .pnpmfile.mjs",
			"pre-install check: 2 binding.gyp path(s) in the root or a package folder; an install builds them: binding.gyp, tools/beta/binding.gyp",
			STOPPED,
		]);
	});

	it("refuses an .npmrc in a folder above a package folder in the pre-install check too", () => {
		const { checkout, listing, deps } = setUp({ files: { "spikes/.npmrc": "x\n" } });
		expect(checkInstallInputs({ checkout, listing, names: true }, deps).lines).toEqual([
			"pre-install check: 1 .npmrc path(s) in the root, a package folder or a folder above one; pnpm reads its settings from them: spikes/.npmrc",
			STOPPED,
		]);
	});

	it("refuses a manifest that isn't a JSON object or holds scripts that aren't one", () => {
		const { checkout, listing, deps } = setUp({
			files: {
				"spikes/alpha/package.json": "{",
				"tools/beta/package.json": '{"scripts":["postinstall"]}',
				"spikes/held/package.json": "[]",
			},
		});
		expect(checkInstallInputs({ checkout, listing, names: true }, deps).lines).toEqual([
			"pre-install check: 3 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: spikes/alpha/package.json, spikes/held/package.json, tools/beta/package.json",
			STOPPED,
		]);
	});

	it("refuses a package folder that is a junction even when the folder list keeps it", () => {
		const { repo, checkout, deps } = setUp();
		repo.link("spikes/joined", "spikes/alpha", "junction");
		const listing = listingOf(repo);
		const dirs = [...DIRS, "spikes/joined"];
		const result = checkInstallInputs(
			{ checkout, listing, names: true },
			{ ...deps, packageDirs: () => ({ dirs, refused: [] }) },
		);
		// Nothing below a link is followed, so nothing there counts as missing either.
		expect(result.lines).toEqual([
			"pre-install check: 1 .npmrc path(s) in the root, a package folder or a folder above one; pnpm reads its settings from them: spikes/joined/.npmrc",
			"pre-install check: 1 binding.gyp path(s) in the root or a package folder; an install builds them: spikes/joined/binding.gyp",
			"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: spikes/joined/package.json",
			STOPPED,
		]);
	});

	it("refuses when the package folders can't be found, and checks the rest", () => {
		const { checkout, listing, deps } = setUp({ files: { ".npmrc": "x" } });
		const failing: InstallDeps = {
			...deps,
			packageDirs: () => {
				throw new Error("pnpm-workspace.yaml has no readable packages: list");
			},
		};
		expect(checkInstallInputs({ checkout, listing, names: true }, failing).lines).toEqual([
			"pre-install check: 1 .npmrc path(s) in the root, a package folder or a folder above one; pnpm reads its settings from them: .npmrc",
			"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: the package folders of pnpm-workspace.yaml",
			STOPPED,
		]);
	});

	it("names ordinary hook scripts with --names, and only the allowed root's manifest, never its script names", () => {
		const { checkout, listing, deps } = setUp({
			files: {
				"package.json": manifest({ test: "x", prepare: "x" }, PINNED),
				"spikes/alpha/package.json": manifest({ postinstall: "x", "pnpm:devPreinstall": "x" }),
				"spikes/held/package.json": held({ test: "x", "held-only": "x", postinstall: "x" }),
			},
		});
		const counted = checkInstallInputs({ checkout, listing }, deps).lines;
		// Two names off the contract (held-only and postinstall), three of it missing.
		expect(counted).toEqual([
			"pre-install check: 3 install hook script(s) in 2 manifest(s)",
			"pre-install check: 5 script name(s) in 1 allowed root manifest(s) are install hooks, missing from its contract or not on it",
			STOPPED,
		]);
		const named = checkInstallInputs({ checkout, listing, names: true }, deps).lines;
		expect(named).toEqual([
			"pre-install check: 3 install hook script(s) in 2 manifest(s): package.json (prepare), spikes/alpha/package.json (postinstall, pnpm:devPreinstall)",
			"pre-install check: 5 script name(s) in 1 allowed root manifest(s) are install hooks, missing from its contract or not on it: spikes/held/package.json",
			STOPPED,
		]);
		expect(named.some((line) => line.includes("held-only"))).toBe(false);
	});

	// The allowed root's names against the contract as sets: what differs is counted, the same count
	// of other names never passes, and no line names a script, with --names or without.
	it("compares the allowed root's script names with its contract as sets, whatever their count", () => {
		const { typecheck, test, "test:heavy": heavy, "test:live": live } = CONTRACT;
		const cases: readonly (readonly [string, string, number])[] = [
			["the contract", held(CONTRACT), 0],
			[
				"the contract in another order",
				held({ "test:live": live, "test:heavy": heavy, test, typecheck }),
				0,
			],
			["one name missing", held({ typecheck, test, "test:heavy": heavy }), 1],
			[
				"a rename to another kit script",
				held({ typecheck, test, "test:heavy": heavy, "test:device": "x" }),
				2,
			],
			["a rename to any other name", held({ typecheck, test, "test:heavy": heavy, lint: "x" }), 2],
			[
				"a hook in place of a name",
				held({ typecheck, test, "test:heavy": heavy, postinstall: "x" }),
				2,
			],
			["one name more", held({ ...CONTRACT, "test:device": "x" }), 1],
			["a hook more", held({ ...CONTRACT, prepare: "x" }), 1],
			["no scripts", held({}), 4],
			["no scripts field", JSON.stringify({ private: true, name: HELD_NAME }), 4],
			[
				"a name spelled in another case",
				held({ typecheck, test, "test:heavy": heavy, "Test:live": "x" }),
				2,
			],
		];
		for (const [label, text, differ] of cases) {
			const { checkout, listing, deps } = setUp({ files: { "spikes/held/package.json": text } });
			for (const names of [false, true]) {
				const { ok, lines } = checkInstallInputs({ checkout, listing, names }, deps);
				const line = `pre-install check: ${differ} script name(s) in 1 allowed root manifest(s) are install hooks, missing from its contract or not on it`;
				const expected =
					differ === 0 ? [PASSED] : [names ? `${line}: spikes/held/package.json` : line, STOPPED];
				expect([label, ok, lines]).toEqual([label, differ === 0, expected]);
			}
		}
	});

	// A package in an allowed root that no reserved word names: the other checks know reserved code by
	// its names, so an ordinary package could take this one in by its plain one.
	it("refuses an allowed root's package without a name that holds a reserved word, and never prints the name", () => {
		const line =
			"pre-install check: 1 allowed root manifest(s) don't name their package with a reserved word, so an ordinary one could depend on it by a plain name";
		const cases: readonly (readonly [string, unknown, boolean])[] = [
			["the short word", word(), true],
			["a scoped name holding it", `@draftyak/hub-${word()}`, true],
			["the word in upper case", `X-${word().toUpperCase()}`, true],
			["the two-part word, each way", `a-${word("-")}-${word("_")}`, true],
			["no name", undefined, false],
			["a plain name", "@draftyak/hub-extra", false],
			["half of the two-part word", word("-").split("-")[0], false],
			["an empty name", "", false],
			["a list holding the word", [word()], false],
			["an object holding the word", { name: word() }, false],
		];
		for (const [label, name, passes] of cases) {
			const { checkout, listing, deps } = setUp({
				files: { "spikes/held/package.json": manifest(CONTRACT, { name }) },
			});
			for (const names of [false, true]) {
				const { ok, lines } = checkInstallInputs({ checkout, listing, names }, deps);
				const expected = [names ? `${line}: spikes/held/package.json` : line, STOPPED];
				expect([label, ok, lines.map(scrub)]).toEqual([
					label,
					passes,
					passes ? [PASSED] : expected,
				]);
			}
		}
	});
});

// pnpm links every bin a package gives into node_modules/.bin, which comes first on the PATH of every
// script it runs and of what that script starts: a bin named for a command a gated route starts would
// run in its place.
describe("the bins an install links", () => {
	const line = (count: number, files: number): string =>
		`pre-install check: ${count} bin name(s) in ${files} manifest(s) are named for a command a gated route or a tool it starts runs by name, which pnpm links ahead of it on the PATH of every script, or are given in a form this check doesn't read`;
	const beta = (more: Readonly<Record<string, unknown>>): Change => ({
		files: { "tools/beta/package.json": manifest({}, { name: "@x/beta", ...more }) },
	});
	const named = (name: string): Change => ({
		files: { "tools/beta/package.json": manifest({}, { name, bin: "./cli.js" }) },
	});
	const folder = (files: Readonly<Record<string, string>>, bin = "bin"): Change => ({
		files: { ...beta({ directories: { bin } }).files, ...files },
	});
	// A long s, which upper-cases to S: a file system that folds case as Unicode does reads it as s.
	const longS = String.fromCharCode(0x17f);
	// Each row: its change over the base checkout, what --names prints after the line, and the count.
	const SHADOWING: Readonly<Record<string, readonly [Change, string, number]>> = {
		"an object bin named node": [
			beta({ bin: { node: "./node.js" } }),
			"tools/beta/package.json (node)",
			1,
		],
		"the same name in another case": [
			beta({ bin: { NoDe: "./node.js" } }),
			"tools/beta/package.json (NoDe)",
			1,
		],
		"a string bin whose package is named node": [
			named("node"),
			"tools/beta/package.json (node)",
			1,
		],
		"a string bin whose package is named @x/node": [
			named("@x/node"),
			"tools/beta/package.json (@x/node)",
			1,
		],
		"a directories.bin folder holding a file named git": [
			folder({ "tools/beta/bin/git": "#!/bin/sh\n" }),
			"tools/beta/package.json (git)",
			1,
		],
		"a directories.bin file whose name upper-cases to sh": [
			folder({ [`tools/beta/bin/${longS}h`]: "x\n" }),
			`tools/beta/package.json (${longS}h)`,
			1,
		],
		"a directories.bin file whose name upper-cases to vitest": [
			folder({ [`tools/beta/bin/vite${longS}t`]: "x\n" }),
			`tools/beta/package.json (vite${longS}t)`,
			1,
		],
		"an object bin named gpgv, which fetch-node looks up on PATH": [
			beta({ bin: { gpgv: "./gpgv.js" } }),
			"tools/beta/package.json (gpgv)",
			1,
		],
		"a string bin whose package is named docker, which fetch-node looks up on PATH": [
			named("docker"),
			"tools/beta/package.json (docker)",
			1,
		],
		"an object bin named node.cmd, which Windows runs for node": [
			beta({ bin: { "node.cmd": "./node.cmd" } }),
			"tools/beta/package.json (node.cmd)",
			1,
		],
		"the root's own bins named sh and pnpm": [
			{
				files: {
					"package.json": manifest(
						{ build: "x" },
						{ ...PINNED, bin: { sh: "./sh.js", pnpm: "./pnpm.js", fakegit: "./g.js" } },
					),
				},
			},
			"package.json (sh, pnpm)",
			2,
		],
	};
	const PASSING: readonly (readonly [string, Change])[] = [
		[
			"object bins named fakenode, node-which and gitx",
			beta({ bin: { fakenode: "./a.js", "node-which": "./b.js", gitx: "./c.js" } }),
		],
		["a string bin whose package is named @x/beta", named("@x/beta")],
		[
			"a directories.bin folder holding fakegit and sub/nodes",
			folder({ "tools/beta/bin/fakegit": "x\n", "tools/beta/bin/sub/nodes": "x\n" }),
		],
	];
	const UNREAD: Readonly<Record<string, Change>> = {
		"a bin that is a number": beta({ bin: 1 }),
		"a bin that is a list": beta({ bin: ["./a.js"] }),
		"an object bin whose target isn't a string": beta({ bin: { a: 1 } }),
		"a string bin beside no name": {
			files: { "tools/beta/package.json": manifest({}, { bin: "./cli.js" }) },
		},
		"a directories field that isn't an object": beta({ directories: "bin" }),
		"a directories.bin that isn't a string": beta({ directories: { bin: 1 } }),
		// Each of these four names a folder of harmless files wherever its path could lead.
		"a directories.bin that climbs": folder(
			{ "tools/beta/bin/fakegit": "x\n", "tools/beta/x/bin/fakegit": "x\n" },
			"x/../bin",
		),
		"an absolute directories.bin": folder({ "tools/beta/bin/fakegit": "x\n" }, "/bin"),
		"a directories.bin holding a backslash": folder(
			{ "tools/beta/bin\\x/fakegit": "x\n" },
			"bin\\x",
		),
		// Windows can't make a folder of this name.
		"a directories.bin holding a colon": folder(
			windows ? {} : { "tools/beta/C:bin/fakegit": "x\n" },
			"C:bin",
		),
		"a directories.bin naming a file": folder({ "tools/beta/cli.js": "x\n" }, "cli.js"),
		"a directories.bin folder holding a node_modules folder": folder({
			"tools/beta/bin/node_modules/x/index.js": "x\n",
		}),
		// pnpm lists the folder when it links the package's bins, after the install has made it.
		"a directories.bin naming a missing folder, which an install could make": folder({}, "gen"),
		// A file system that folds case reads Node_Modules as the folder an install fills.
		"a directories.bin through a missing Node_Modules folder": folder({}, "Node_Modules/c/tools"),
		"a directories.bin through a NODE_MODULES folder that is there": folder(
			{ "tools/beta/NODE_MODULES/c/tools/x": "x\n" },
			"NODE_MODULES/c/tools",
		),
		"a directories.bin through a node_modules folder spelled with a long s that is there": folder(
			{ [`tools/beta/node_module${longS}/c/tools/x`]: "x\n" },
			`node_module${longS}/c/tools`,
		),
		// git tracks no .git folder in any case, so this one is written after the commit.
		"a directories.bin through a .GIT folder that is there": {
			...folder({}, ".GIT/c/tools"),
			untracked: { "tools/beta/.GIT/c/tools/x": "x\n" },
		},
	};

	it("holds the commands a bin may not take, every command the repository's own scripts start among them", async () => {
		expect(BIN_COMMANDS).toEqual([
			...["node", "pnpm", "pnpx", "npm", "npx", "corepack", "sh", "cmd", "git"],
			...["tsc", "vitest", "vite", "biome", "tsdown", "tauri", "turbo", "cargo", "rustc", "rustup"],
			...["uvx", "docker", "gpgv", "tasklist", "ps"],
		]);
		const { listing } = await listCheckout(ownRepo);
		if (listing === null) throw new Error("the repository couldn't be listed");
		const checkout = new Checkout(ownRepo);
		const dirs = ["", ...packageDirs(checkout, listing).dirs];
		const started = new Set<string>();
		for (const dir of dirs) {
			const text = checkout.readText(dir === "" ? "package.json" : `${dir}/package.json`);
			if (text === "unreadable") continue;
			for (const word of scriptCommands(text)) started.add(word);
		}
		expect(started.size).toBeGreaterThan(0);
		expect([...started].filter((word) => !shadowsCommand(word))).toEqual([]);
	});

	it("refuses before an install a bin named for one of them, in any case, from an object's keys, a string bin's package name without its scope and each file below directories.bin, and passes others", () => {
		for (const [label, [change, shown, count]] of Object.entries(SHADOWING)) {
			const { checkout, listing, deps } = setUp(change);
			expect([label, checkInstallInputs({ checkout, listing }, deps).lines]).toEqual([
				label,
				[line(count, 1), STOPPED],
			]);
			expect([label, checkInstallInputs({ checkout, listing, names: true }, deps).lines]).toEqual([
				label,
				[`${line(count, 1)}: ${shown}`, STOPPED],
			]);
		}
		for (const [label, change] of PASSING) {
			const { checkout, listing, deps } = setUp(change);
			expect([label, checkInstallInputs({ checkout, listing }, deps).lines]).toEqual([
				label,
				[PASSED],
			]);
		}
	});

	it("refuses a bin given in a form this check doesn't read", () => {
		for (const [label, change] of Object.entries(UNREAD)) {
			const { checkout, listing, deps } = setUp(change);
			expect([label, checkInstallInputs({ checkout, listing, names: true }, deps).lines]).toEqual([
				label,
				[`${line(1, 1)}: tools/beta/package.json`, STOPPED],
			]);
		}
	});

	// A directories.bin folder holding a link named node, which the walk doesn't follow (a file symlink
	// where this host makes one, else a junction), or a file named node hard-linked to another, which
	// pnpm links as it does any file there.
	const BIN_FILES = {
		"tools/beta/bin/fakegit": "x\n",
		"tools/beta/cli.js": "x\n",
		"tools/beta/lib/x.js": "x\n",
	};
	const LINKED: Readonly<Record<string, readonly [(repo: TempRepo) => void, string]>> = {
		"a link named node": [
			canLink("file")
				? (repo) => repo.link("tools/beta/bin/node", "tools/beta/cli.js", "file")
				: (repo) => repo.link("tools/beta/bin/node", "tools/beta/lib", "junction"),
			"tools/beta/package.json",
		],
		"a hard-linked file named node": [
			(repo) => repo.hardlink("tools/beta/bin/node", "tools/beta/cli.js"),
			"tools/beta/package.json (node)",
		],
	};
	const linkedLines = (make: (repo: TempRepo) => void, hooks = { checkInstallInputs }) => {
		const { repo, checkout, listing, deps } = setUp(folder(BIN_FILES));
		make(repo);
		return hooks.checkInstallInputs({ checkout, listing, names: true }, deps).lines;
	};

	it("refuses a link below directories.bin unread, and reads a hard-linked file there as a bin of its name", () => {
		for (const [label, [make, shown]] of Object.entries(LINKED)) {
			expect([label, linkedLines(make)]).toEqual([label, [`${line(1, 1)}: ${shown}`, STOPPED]]);
		}
		expect(linkedLines(() => {})).toEqual([PASSED]);
	});

	it("the same rows through copies without the branch each takes", async () => {
		const file = "tools/verify/lib/hooks.ts";
		const walked = [
			'\t\tif (found === "file" || found === "hardlink") names.push(name);',
			'\t\telse if (found !== "dir" || name === "node_modules" || name === ".git") whole = false;',
		].join("\n");
		const parts: readonly (readonly [string, string, string])[] = [
			[
				"a link named node",
				'else if (found !== "dir" || name === "node_modules" || name === ".git") whole = false;',
				'else if (name === "node_modules" || name === ".git") whole = false;',
			],
			[
				"a hard-linked file named node",
				walked,
				[
					'\t\tif (found === "file") names.push(name);',
					'\t\telse if ((found !== "dir" && found !== "hardlink") || name === "node_modules" || name === ".git")',
					"\t\t\twhole = false;",
				].join("\n"),
			],
		];
		for (const [row, from, to] of parts) {
			const at = mutatedLibrary(copies, [{ file, from, to }]);
			const hooks = (await import(at(file))) as typeof import("../lib/hooks.ts");
			const [make] = LINKED[row] ?? [() => {}];
			expect([row, linkedLines(make, hooks)]).toEqual([row, [PASSED]]);
		}
	});

	it("the missing and node_modules rows through copies without the check each takes", async () => {
		const file = "tools/verify/lib/hooks.ts";
		const kept = '\treturn kind === "dir" && whole ? names : null;';
		const parts: readonly (readonly [string, string, string, string])[] = [
			[
				"a missing folder taken as holding no bins",
				kept,
				`\tif (kind === "missing") return [...bins.names];\n${kept}`,
				"a directories.bin naming a missing folder, which an install could make",
			],
			[
				"node_modules and .git compared as written",
				"UNWALKED.includes(folded)",
				"UNWALKED.includes(part)",
				"a directories.bin through a NODE_MODULES folder that is there",
			],
			[
				"node_modules and .git compared as written",
				"UNWALKED.includes(folded)",
				"UNWALKED.includes(part)",
				"a directories.bin through a .GIT folder that is there",
			],
			[
				"node_modules and .git folded by lower case alone",
				'const folded = part.normalize("NFC").toUpperCase().toLowerCase();',
				"const folded = part.toLowerCase();",
				"a directories.bin through a node_modules folder spelled with a long s that is there",
			],
		];
		for (const [label, from, to, row] of parts) {
			const at = mutatedLibrary(copies, [{ file, from, to }]);
			const hooks = (await import(at(file))) as typeof import("../lib/hooks.ts");
			const { checkout, listing, deps } = setUp(UNREAD[row]);
			expect([label, hooks.checkInstallInputs({ checkout, listing }, deps).lines]).toEqual([
				label,
				[PASSED],
			]);
		}
	});

	const throughCopies = async (
		parts: readonly (readonly [string, string, string, readonly string[]])[],
	): Promise<void> => {
		const file = "tools/verify/lib/hooks.ts";
		for (const [label, from, to, rows] of parts) {
			const at = mutatedLibrary(copies, [{ file, from, to }]);
			const hooks = (await import(at(file))) as typeof import("../lib/hooks.ts");
			for (const row of rows) {
				const { checkout, listing, deps } = setUp(UNREAD[row]);
				expect([label, row, hooks.checkInstallInputs({ checkout, listing }, deps).lines]).toEqual([
					label,
					row,
					[PASSED],
				]);
			}
		}
	};

	it("the climbing and absolute rows through copies without the check each takes", async () => {
		await throughCopies([
			[
				"a climb skipped",
				'if (part === ".." || UNWALKED.includes(folded)) return null;',
				'if (part === "..") continue;\n\t\tif (UNWALKED.includes(folded)) return null;',
				["a directories.bin that climbs"],
			],
			[
				"an absolute path taken",
				'|| bins.folder.startsWith("/")) return null;',
				") return null;",
				["an absolute directories.bin"],
			],
		]);
	});

	// On Windows the walk refuses a name with a backslash or a colon itself.
	it.skipIf(windows)(
		"the backslash and colon rows through a copy without their check, where a name can hold them",
		async () => {
			await throughCopies([
				[
					"a backslash and a colon taken",
					".test(bins.folder) ||",
					'.test("") ||',
					["a directories.bin holding a backslash", "a directories.bin holding a colon"],
				],
			]);
		},
	);

	it("refuses a workspace package the root depends on whose bin is named node, which pnpm would put first on the PATH of pnpm run verify", () => {
		const lock = [
			"lockfileVersion: '9.0'",
			"",
			"settings:",
			"  autoInstallPeers: true",
			"  excludeLinksFromLockfile: false",
			"",
			"importers:",
			"",
			"  .:",
			"    devDependencies:",
			"      '@x/beta':",
			"        specifier: workspace:*",
			"        version: link:tools/beta",
			"",
			"  tools/beta: {}",
			"",
		].join("\n");
		const root = manifest(
			{ verify: "node tools/verify/verify.ts" },
			{ ...PINNED, devDependencies: { "@x/beta": "workspace:*" } },
		);
		const files = { ...beta({ bin: { node: "./node.js" } }).files, "package.json": root };
		const { checkout, listing, deps } = setUp({ files: { ...files, "pnpm-lock.yaml": lock } });
		expect(checkInstallInputs({ checkout, listing, names: true }, deps).lines).toEqual([
			`${line(1, 1)}: tools/beta/package.json (node)`,
			STOPPED,
		]);
	});

	it("refuses a lockfile that marks hasBin a registry package that isn't a reviewed one, whose bins a frozen install links", () => {
		const lock = (key: string): string =>
			[
				"lockfileVersion: '9.0'",
				"",
				"settings:",
				"  autoInstallPeers: true",
				"  excludeLinksFromLockfile: false",
				"",
				"packages:",
				"",
				`  ${key}:`,
				"    resolution: {integrity: sha512-Qx0=}",
				"    hasBin: true",
				"",
			].join("\n");
		const run = (key: string) => {
			const { checkout, listing, deps } = setUp({ files: { "pnpm-lock.yaml": lock(key) } });
			return checkInstallInputs({ checkout, listing, names: true }, deps).lines;
		};
		expect(run("node@22.0.0")).toEqual([
			"pre-install check: 1 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root: pnpm-lock.yaml",
			STOPPED,
		]);
		expect(run("vite@8.3.4")).toEqual([PASSED]);
	});

	it("refuses a lockfile whose dependency installs a required peer that isn't a reviewed one, whose bins a frozen install links whatever the lockfile marks", () => {
		const lock = (peer: string, version: string): string =>
			[
				"lockfileVersion: '9.0'",
				"",
				"settings:",
				"  autoInstallPeers: true",
				"  excludeLinksFromLockfile: false",
				"",
				"importers:",
				"",
				"  .:",
				"    devDependencies:",
				"      carrier:",
				"        specifier: 1.0.0",
				`        version: 1.0.0(${peer}@${version})`,
				"",
				"packages:",
				"",
				"  carrier@1.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				"    peerDependencies:",
				`      ${peer}: '*'`,
				"",
				`  ${peer}@${version}:`,
				"    resolution: {integrity: sha512-Qx0=}",
				"",
				"snapshots:",
				"",
				`  carrier@1.0.0(${peer}@${version}):`,
				"    dependencies:",
				`      ${peer}: ${version}`,
				"",
				`  ${peer}@${version}: {}`,
				"",
			].join("\n");
		const run = (peer: string, version: string) => {
			const files = { "pnpm-lock.yaml": lock(peer, version) };
			const { checkout, listing, deps } = setUp({ files });
			return checkInstallInputs({ checkout, listing, names: true }, deps).lines;
		};
		expect(run("node", "22.0.0")).toEqual([
			"pre-install check: 1 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root: pnpm-lock.yaml",
			STOPPED,
		]);
		expect(run("zod", "4.6.7")).toEqual([PASSED]);
	});

	it("the same rows through copies without each part of the rule", async () => {
		const file = "tools/verify/lib/hooks.ts";
		const parts: readonly (readonly [string, string, string, readonly string[]])[] = [
			[
				"no command names",
				"const COMMANDS: ReadonlySet<string> = new Set(BIN_COMMANDS);",
				"const COMMANDS: ReadonlySet<string> = new Set<string>();",
				Object.keys(SHADOWING),
			],
			[
				"no gpgv or docker",
				'...["uvx", "docker", "gpgv", "tasklist", "ps"],',
				'...["uvx", "tasklist", "ps"],',
				[
					"an object bin named gpgv, which fetch-node looks up on PATH",
					"a string bin whose package is named docker, which fetch-node looks up on PATH",
				],
			],
			[
				"names compared as written",
				'COMMANDS.has(word.normalize("NFC").toUpperCase().toLowerCase()),',
				"COMMANDS.has(word),",
				["the same name in another case"],
			],
			[
				"names folded by lower case alone",
				'COMMANDS.has(word.normalize("NFC").toUpperCase().toLowerCase()),',
				"COMMANDS.has(word.toLowerCase()),",
				[
					"a directories.bin file whose name upper-cases to sh",
					"a directories.bin file whose name upper-cases to vitest",
				],
			],
			[
				"no scope dropped",
				'const last = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\\\")) + 1);',
				"const last = name;",
				["a string bin whose package is named @x/node"],
			],
			[
				"no extension cut",
				'return [last, last.split(".")[0] ?? ""].some((word) =>',
				"return [last].some((word) =>",
				["an object bin named node.cmd, which Windows runs for node"],
			],
			[
				"no string bin's package name",
				"names = [value.name];",
				"names = [];",
				["a string bin whose package is named node", "a string bin whose package is named @x/node"],
			],
			[
				"no directories.bin",
				"if (bins.folder === null) return [...bins.names];",
				'if (bins.folder !== "") return [...bins.names];',
				["a directories.bin folder holding a file named git"],
			],
		];
		for (const [label, from, to, rows] of parts) {
			const at = mutatedLibrary(copies, [{ file, from, to }]);
			const hooks = (await import(at(file))) as typeof import("../lib/hooks.ts");
			for (const row of rows) {
				const [change] = SHADOWING[row] ?? [{}];
				const { checkout, listing, deps } = setUp(change);
				expect([label, row, hooks.checkInstallInputs({ checkout, listing }, deps).lines]).toEqual([
					label,
					row,
					[PASSED],
				]);
			}
		}
	});
});

// The launchers start turbo's and Biome's binaries from the packages an install puts in the root's
// node_modules, so the root holds both to the reviewed registry versions.
describe("the root's tool pins", () => {
	const LINE =
		"pre-install check: the root manifest gives turbo or @biomejs/biome a spec other than its reviewed registry version, or holds a dependency field that isn't an object; the launchers start the binaries those packages install";
	const root = (more: Readonly<Record<string, unknown>>): string =>
		manifest({ build: "x" }, { ...PINNED, ...more });
	const REFUSED: Readonly<Record<string, Change>> = {
		"turbo from a workspace package named turbo": {
			files: {
				"package.json": root({ devDependencies: { turbo: "workspace:*" } }),
				"tools/beta/package.json": manifest({}, { name: "turbo" }),
			},
		},
		"@biomejs/biome from a workspace package of that name": {
			files: {
				"package.json": root({ devDependencies: { "@biomejs/biome": "workspace:*" } }),
				"tools/beta/package.json": manifest({}, { name: "@biomejs/biome" }),
			},
		},
		"turbo at another version": {
			files: { "package.json": root({ devDependencies: { turbo: "2.11.9" } }) },
		},
		"@biomejs/biome at a range": {
			files: { "package.json": root({ devDependencies: { "@biomejs/biome": "^2.5.15" } }) },
		},
		"turbo pinned in one field and given another spec in another": {
			files: {
				"package.json": root({
					devDependencies: { turbo: "2.11.8" },
					dependencies: { turbo: "2.11.9" },
				}),
			},
		},
		"turbo in optionalDependencies from a workspace package named turbo": {
			files: {
				"package.json": root({ optionalDependencies: { turbo: "workspace:*" } }),
				"tools/beta/package.json": manifest({}, { name: "turbo" }),
			},
		},
		"@biomejs/biome in peerDependencies at another version": {
			files: { "package.json": root({ peerDependencies: { "@biomejs/biome": "2.5.16" } }) },
		},
		"Turbo, which a file system that folds case reads as turbo": {
			files: { "package.json": root({ devDependencies: { Turbo: "2.11.8" } }) },
		},
		"Turbo with an empty spec": {
			files: { "package.json": root({ devDependencies: { Turbo: "" } }) },
		},
		"Turbo with a null spec": {
			files: { "package.json": root({ devDependencies: { Turbo: null } }) },
		},
		"a dependency field that isn't an object": {
			files: { "package.json": root({ devDependencies: "turbo@2.11.8" }) },
		},
	};
	const PINNED_ROOTS: readonly Readonly<Record<string, unknown>>[] = [
		{ devDependencies: { turbo: "2.11.8", "@biomejs/biome": "2.5.15", typescript: "7.0.2" } },
		{ dependencies: { turbo: "2.11.8" }, devDependencies: { turbo: "2.11.8" } },
		{},
	];

	it("refuses before an install a root spec of turbo or @biomejs/biome other than its reviewed registry version, and passes the pins", () => {
		for (const [label, change] of Object.entries(REFUSED)) {
			const { checkout, listing, deps } = setUp(change);
			expect([label, checkInstallInputs({ checkout, listing, names: true }, deps).lines]).toEqual([
				label,
				[`${LINE}: package.json`, STOPPED],
			]);
		}
		for (const more of PINNED_ROOTS) {
			const { checkout, listing, deps } = setUp({ files: { "package.json": root(more) } });
			expect([more, checkInstallInputs({ checkout, listing }, deps).lines]).toEqual([
				more,
				[PASSED],
			]);
		}
		// The repository's own root manifest holds the pins.
		const own = JSON.parse(readFileSync(path.join(ownRepo, "package.json"), "utf8")) as {
			devDependencies: Record<string, string>;
		};
		expect([own.devDependencies.turbo, own.devDependencies["@biomejs/biome"]]).toEqual([
			toolPin("turbo"),
			toolPin("@biomejs/biome"),
		]);
	});

	it("the same rows through copies without each part of the rule", async () => {
		const parts: readonly (readonly [string, LibraryChange, readonly string[]])[] = [
			[
				"any spec taken",
				{
					file: "tools/verify/lib/hooks.ts",
					from: "return pin === undefined || (pin !== null && spec === pin);",
					to: "return true;",
				},
				Object.keys(REFUSED).filter((label) => label !== "a dependency field that isn't an object"),
			],
			[
				"a field that isn't an object skipped",
				{
					file: "tools/verify/lib/hooks.ts",
					from: "if (!isRecord(entries)) return null;",
					to: "if (!isRecord(entries)) continue;",
				},
				["a dependency field that isn't an object"],
			],
			[
				"dependencies left out",
				{
					file: "tools/verify/lib/hooks.ts",
					from: 'const DEPENDENCY_FIELDS = [\n\t"dependencies",\n',
					to: "const DEPENDENCY_FIELDS = [\n",
				},
				["turbo pinned in one field and given another spec in another"],
			],
			[
				"optionalDependencies left out",
				{ file: "tools/verify/lib/hooks.ts", from: '\t"optionalDependencies",\n', to: "" },
				["turbo in optionalDependencies from a workspace package named turbo"],
			],
			[
				"peerDependencies left out",
				{ file: "tools/verify/lib/hooks.ts", from: '\t"peerDependencies",\n', to: "" },
				["@biomejs/biome in peerDependencies at another version"],
			],
			[
				"names compared as written",
				{
					file: "tools/verify/lib/listing.ts",
					from: "if (anyCase(tool) === anyCase(name)) return name === tool ? version : null;",
					to: "if (tool === name) return version;",
				},
				["Turbo, which a file system that folds case reads as turbo"],
			],
			[
				"a name in another case pinned to an empty spec",
				{
					file: "tools/verify/lib/listing.ts",
					from: "return name === tool ? version : null;",
					to: 'return name === tool ? version : "";',
				},
				["Turbo with an empty spec"],
			],
			[
				"a null pin taken as a spec",
				{
					file: "tools/verify/lib/hooks.ts",
					from: "return pin === undefined || (pin !== null && spec === pin);",
					to: "return pin === undefined || spec === pin;",
				},
				["Turbo with a null spec"],
			],
		];
		for (const [label, change, rows] of parts) {
			const at = mutatedLibrary(copies, [change]);
			const hooks = (await import(
				at("tools/verify/lib/hooks.ts")
			)) as typeof import("../lib/hooks.ts");
			const lib = (await import(
				at("tools/verify/lib/listing.ts")
			)) as typeof import("../lib/listing.ts");
			for (const row of rows) {
				const { checkout, listing, deps } = setUp(REFUSED[row]);
				const copied = { ...deps, toolPin: lib.toolPin };
				expect([label, row, hooks.checkInstallInputs({ checkout, listing }, copied).lines]).toEqual(
					[label, row, [PASSED]],
				);
			}
		}
	});
});
