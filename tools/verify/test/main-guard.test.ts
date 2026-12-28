import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { runtimeSpecifiers } from "../lib/imports.ts";
import { capture } from "../lib/spawn.ts";
import { ownRepo } from "./temp-repo.ts";

// Every entry under tools/, and the two others CI starts, with the code each exits with when its
// own import.meta.main isn't true or false. import.meta.main came in Node 22.18 and 24.2, after
// 23.6 began stripping types by default, so on 23.6 to 24.1 a plain `if (import.meta.main)` runs
// nothing and exits 0. reserved-tests.ts exits 2, as its 1 is the answer "not reserved". There, an
// entry may stop first at the check of a module it imports, with that module's code.
const ENTRIES: readonly (readonly [string, number])[] = [
	["reserved-tests.ts", 2],
	["spikes/kit/run.ts", 1],
	["tools/adr-check/src/cli.ts", 1],
	["tools/ci-checks/src/browser-setup.ts", 1],
	["tools/ci-checks/src/changes.ts", 1],
	["tools/ci-checks/src/ci-minutes.ts", 1],
	["tools/ci-checks/src/commit-identity.ts", 1],
	["tools/ci-checks/src/dco.ts", 1],
	["tools/ci-checks/src/heavy-shards.ts", 1],
	["tools/ci-checks/src/native-store.ts", 1],
	["tools/ci-checks/src/native-supervisor.ts", 1],
	["tools/ci-checks/src/native-transport.ts", 1],
	["tools/ci-checks/src/node-pin.ts", 1],
	["tools/ci-checks/src/pr-meta.ts", 1],
	["tools/ci-checks/src/pr-preflight.ts", 1],
	["tools/ci-checks/src/pr-size.ts", 1],
	["tools/ci-checks/src/reserved-inventory.ts", 1],
	["tools/ci-checks/src/spikes-run.ts", 1],
	["tools/ci-checks/src/verification-receipt.ts", 1],
	["tools/fetch-node/fetch-node.mjs", 1],
	["tools/launch-checks/src/performance-corpus-cli.ts", 1],
	["tools/launch-checks/src/performance-samples-cli.ts", 1],
	["tools/native-dependency-policy/src/database-materializer-cli.ts", 1],
	["tools/native-dependency-policy/src/finite-policy-ci.ts", 1],
	["tools/vendor-guard/src/cli.ts", 1],
	["tools/verify/gate.ts", 1],
	["tools/verify/lib/worktree-inventory.ts", 1],
	["tools/verify/m0-prefetch.ts", 1],
	["tools/verify/prefetch.ts", 1],
	["tools/verify/preinstall.ts", 1],
	["tools/verify/reserved-proof.ts", 1],
	["tools/verify/reserved-tripwire.ts", 1],
	["tools/verify/turbo.ts", 1],
	["tools/verify/verify.ts", 1],
];
// Entries that import packages, which a copy outside the repository can't load: their check is held as
// text.
const PACKAGED: readonly string[] = [
	"tools/bundle-hub/src/cli.ts",
	"tools/installers/src/build.ts",
	"tools/installers/src/prepare.ts",
	"tools/launch-checks/src/candidate-cli.ts",
	"tools/launch-checks/src/community-cli.ts",
	"tools/launch-checks/src/docs-cli.ts",
	"tools/launch-checks/src/issues-cli.ts",
	"tools/launch-checks/src/metadata-cli.ts",
	"tools/launch-checks/src/privacy-cli.ts",
	"tools/launch-checks/src/runbook-cli.ts",
	"tools/launch-checks/src/runbook-fake-cli.ts",
	"tools/launch-checks/src/threats-cli.ts",
	"tools/native-app-release/src/cli.ts",
	"tools/packaging/src/manifest.ts",
	"tools/packaging/src/npm.ts",
	"tools/release-guard/src/cli.ts",
];
// The doctor needs no check: where import.meta.main isn't true or false, it goes by the path Node was
// started with, and then refuses that Node with its own report.
const DOCTOR = "tools/doctor/doctor.ts";
const UNSET = "nothing ran: this Node can't say if it started this file (see .node-version)";

// The check an entry makes before its guard.
const CHECK =
	/if \(typeof import\.meta\.main !== "boolean"\) \{\n\tconsole\.error\("[^"\n]*"\);\n\tprocess\.exit\(\d\);\n\}\n(?=if \(import\.meta\.main\))/g;
const unset = (source: string): string => source.replaceAll("import.meta.main", "(void 0)");
const kept = (source: string): string => source;

// What each mode writes for import.meta.main, as a literal, in the entry and in the files it
// imports: unset (undefined in the entry alone), unset-all (in every module, as on Node 23.6 to
// 24.1, which strip types but don't set it), imported (false in the entry, as Node sets it in a
// module another one imports) or plain (unset, with the check before the entry's guard taken out).
const MODES = {
	unset: [unset, kept],
	"unset-all": [unset, unset],
	imported: [(source: string): string => source.replaceAll("import.meta.main", "false"), kept],
	plain: [
		(source: string): string => {
			const found = source.match(CHECK)?.length ?? 0;
			if (found !== 1) throw new Error(`the entry holds ${found} checks before its guard`);
			return unset(source.replace(CHECK, ""));
		},
		kept,
	],
} as const;

// Each file's relative specifiers, scanned once for all the rows: the entries share most of their
// imports, some of them large modules.
const relatives = new Map<string, readonly string[]>();
function relativeSpecifiers(rel: string): readonly string[] {
	let found = relatives.get(rel);
	if (found === undefined) {
		const text = readFileSync(path.join(ownRepo, rel), "utf8");
		found = runtimeSpecifiers(text)
			.map(({ value }) => value)
			.filter((value) => value.startsWith("."));
		relatives.set(rel, found);
	}
	return found;
}

// The entry and every file of this repository it imports, through relative specifiers at any depth,
// below the root with / separators.
function withImports(entry: string): string[] {
	const seen = new Set<string>();
	const visit = (rel: string): void => {
		if (seen.has(rel)) return;
		seen.add(rel);
		for (const value of relativeSpecifiers(rel)) {
			visit(path.posix.join(path.posix.dirname(rel), value));
		}
	};
	visit(entry);
	return [...seen];
}

// The folder that holds this file's copies of the entries.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-entries-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Writes the entry as `how` says, with the files it imports, into a new folder in the repository's
// layout, and starts that copy with an option no entry takes: an entry whose main ran would refuse
// it before doing anything.
async function started(how: keyof typeof MODES, rel: string) {
	const [inEntry, inImports] = MODES[how];
	const dir = mkdtempSync(path.join(copies, "entry-"));
	writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');
	for (const file of withImports(rel)) {
		const at = path.join(dir, ...file.split("/"));
		const text = readFileSync(path.join(ownRepo, file), "utf8");
		mkdirSync(path.dirname(at), { recursive: true });
		writeFileSync(at, file === rel ? inEntry(text) : inImports(text));
	}
	const { code, stdout, stderr } = await capture(
		{ command: process.execPath, args: [path.join(dir, ...rel.split("/")), "--no-such-option"] },
		{ cwd: ownRepo },
	);
	return { code, stdout, stderr };
}

describe("each entry's guard", () => {
	it("names every module under tools/ that reads import.meta.main, its tests and fixtures aside", async () => {
		const listed = await capture(
			{ command: "git", args: ["ls-files", "-z", "--", "tools"] },
			{ cwd: ownRepo },
		);
		const reading = listed.stdout
			.split("\0")
			.filter((rel) => /\.[cm]?[jt]s$/.test(rel) && !reservedWord.test(rel))
			.filter((rel) => !/(?:^|\/)(?:test|fixtures)\/|\.test\.[cm]?[jt]s$/.test(rel))
			.filter((rel) => readFileSync(path.join(ownRepo, rel), "utf8").includes("import.meta.main"));
		const started = ENTRIES.map(([rel]) => rel).filter((rel) => rel.startsWith("tools/"));
		const named = [...started, ...PACKAGED, DOCTOR];
		expect([listed.code, reading.toSorted()]).toEqual([0, named.toSorted()]);
	});

	it.each(PACKAGED)("%s makes the check right before its guard", (rel) => {
		const source = readFileSync(path.join(ownRepo, rel), "utf8");
		expect([source.match(CHECK)?.length, source.includes(UNSET)]).toEqual([1, true]);
	});

	it.each(ENTRIES)(
		"%s exits %i with one line, running nothing, when its own import.meta.main isn't true or false",
		async (rel, code) => {
			expect(await started("unset", rel)).toEqual({ code, stdout: "", stderr: `${UNSET}\n` });
		},
	);

	it.each(ENTRIES)(
		"%s fails with one line, running nothing, when no module's import.meta.main is true or false",
		async (rel) => {
			const run = await started("unset-all", rel);
			expect(run.code).not.toBe(0);
			expect([run.stdout, run.stderr]).toEqual(["", `${UNSET}\n`]);
		},
	);

	it.each(ENTRIES)("%s runs nothing when another module imports it", async (rel) => {
		expect(await started("imported", rel)).toEqual({ code: 0, stdout: "", stderr: "" });
	});

	it.each(ENTRIES)(
		"%s exits 0 and prints nothing when import.meta.main isn't true or false, once its guard is a plain import.meta.main again",
		async (rel) => {
			expect(await started("plain", rel)).toEqual({ code: 0, stdout: "", stderr: "" });
		},
	);
});
