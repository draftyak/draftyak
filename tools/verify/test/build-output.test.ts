import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type GateRun, gateRefusals } from "./gate-run.ts";
import { type LibraryChange, mutatedLibrary, type TempRepo } from "./temp-repo.ts";

// What a package's own build leaves in its dist folder: CI's jobs run the gate again after they
// build, and a listed file that names a built file must read the same then as on a clean checkout.
const repos: TempRepo[] = [];
const copies: string[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
	for (const copy of copies.splice(0)) rmSync(copy, { recursive: true, force: true });
});

type Files = Readonly<Record<string, string>>;
// What the gate refuses, each once: two checks may name one file.
const refusals = async (
	files: Files,
	ignored: Files = {},
	run: GateRun = {},
): Promise<string[]> => [...new Set(await gateRefusals(repos, files, ignored, run))];

// The gate of a copy of the library with one text changed.
async function copyWith(file: LibraryChange["file"], from: string, to: string): Promise<GateRun> {
	const base = mkdtempSync(path.join(tmpdir(), "draftyak-build-output-"));
	copies.push(base);
	const at = mutatedLibrary(base, [{ file, from, to }]);
	return {
		copy: (await import(at("tools/verify/lib/gate.ts"))) as typeof import("../lib/gate.ts"),
	};
}
const REFERENCES = "tools/verify/lib/references.ts";
const DISCOVERY = "tools/verify/lib/discovery.ts";
const GATE = "tools/verify/lib/gate.ts";

const manifest = (name: string, scripts: Files, rest: object = {}): string =>
	`${JSON.stringify({ name, type: "module", scripts, ...rest })}\n`;
const BUILT = 'import "../dist/index.mjs";\n';
const NOTHING = "export {};\n";

// A package with a build, whose exports and test name what the build writes, and that build.
const PACKAGE: Files = {
	"packages/s/package.json": manifest(
		"s",
		{ build: "tsdown" },
		{ exports: { ".": { types: "./dist/index.d.mts", default: "./dist/index.mjs" } } },
	),
	"packages/s/src/index.ts": NOTHING,
	"packages/s/test/built.mjs": BUILT,
};
const BUILD: Files = {
	"packages/s/dist/index.mjs": NOTHING,
	"packages/s/dist/index.d.mts": NOTHING,
	"packages/s/dist/node_modules/x/index.mjs": NOTHING,
};

describe("a package's own build output", () => {
	it("counts as missing where a listed file names it, so a build changes no verdict", async () => {
		expect(await refusals(PACKAGE)).toEqual([]);
		expect(await refusals(PACKAGE, BUILD)).toEqual([]);
		const named = await copyWith(REFERENCES, "return made ?", "return false ?");
		expect(await refusals(PACKAGE, BUILD, named)).toEqual([
			"packages/s/dist/index.d.mts (unlisted)",
			"packages/s/dist/index.mjs (unlisted)",
		]);
		const folder = await copyWith(DISCOVERY, "below(rel) && !built(rel)", "below(rel)");
		expect(await refusals(PACKAGE, BUILD, folder)).toEqual(["packages/s/dist/node_modules (dir)"]);
	}, 240_000);

	it("is only the dist folder of a package that has a build script", async () => {
		const files = {
			...PACKAGE,
			"packages/s/test/others.mjs": 'import "../gen/x.mjs";\nimport "../src/dist/x.mjs";\n',
			"packages/t/package.json": manifest("t", { test: "vitest run" }),
			"packages/t/test/built.mjs": BUILT,
			"packages/u/package.json": '{ "name": "u" }\n',
			"packages/u/test/built.mjs": BUILT,
			"tools/x.mjs": 'import "../dist/index.mjs";\n',
		};
		const ignored = Object.fromEntries(
			[
				"dist/index.mjs",
				"packages/s/gen/node_modules/x/index.mjs",
				"packages/s/gen/x.mjs",
				"packages/s/src/dist/x.mjs",
				"packages/t/dist/index.mjs",
				"packages/t/dist/node_modules/x/index.mjs",
				"packages/u/dist/index.mjs",
			].map((file) => [file, NOTHING]),
		);
		expect(await refusals(files)).toEqual([]);
		const held = [
			"dist/index.mjs (unlisted)",
			"packages/s/gen/node_modules (dir)",
			"packages/s/gen/x.mjs (unlisted)",
			"packages/s/src/dist/x.mjs (unlisted)",
			"packages/t/dist/index.mjs (unlisted)",
			"packages/t/dist/node_modules (dir)",
			"packages/u/dist/index.mjs (unlisted)",
		];
		expect(await refusals(files, { ...BUILD, ...ignored })).toEqual(held);
		const anyScript = await copyWith(REFERENCES, '([key]) => key === "build"', "() => true");
		expect(await refusals(files, ignored, anyScript)).toEqual(
			held.filter((line) => !line.startsWith("packages/t/")),
		);
		const anyFolder = await copyWith(REFERENCES, "/dist/`)", "/`)");
		expect(await refusals(files, ignored, anyFolder)).toEqual(
			held.filter((line) => !line.startsWith("packages/s/")),
		);
	}, 240_000);

	it("is held as anywhere where a tool picks a file up there by itself", async () => {
		const kinds = {
			".env": "file",
			"__snapshots__/a.test.ts.snap": "unlisted",
			"a.test.ts": "unlisted",
			"package.json": "unlisted",
			"postcss.config.js": "file",
			"tsconfig.json": "unlisted",
			"vitest.config.ts": "unlisted",
		};
		const names = Object.keys(kinds).map((name) => [`packages/s/dist/${name}`, NOTHING]);
		expect(await refusals(PACKAGE, Object.fromEntries(names))).toEqual(
			Object.entries(kinds).map(([name, kind]) => `packages/s/dist/${name} (${kind})`),
		);
	}, 120_000);

	it("may hold a package.json that says nothing but its module type", async () => {
		const TYPE = '{"type":"module"}\n';
		const own = "packages/s/dist/package.json";
		const passing = {
			[own]: TYPE,
			"packages/s/dist/esm/package.json": '{ "type": "module" }',
		};
		expect(await refusals(PACKAGE, { ...BUILD, ...passing })).toEqual([]);
		const texts = [
			"{}",
			'{"imports":{"#x":"../x.mjs"}}',
			'{"type":"addon"}',
			'{"type":"commonjs"}',
			'{"type":"module","postcss":{}}',
			'{"type":"module"} // {"postcss":{}}',
			'[{"type":"module"}]',
		];
		const other = Object.fromEntries(
			texts.map((text, index) => [`packages/s/dist/${index}/package.json`, text]),
		);
		const beside = { "packages/s/gen/package.json": TYPE };
		const held = (files: Files): string[] => Object.keys(files).map((rel) => `${rel} (unlisted)`);
		const all = { ...other, ...beside };
		expect(await refusals(PACKAGE, all)).toEqual(held(all));
		const anyFolder = await copyWith(DISCOVERY, "built(rel) && TYPE_ONLY", "TYPE_ONLY");
		expect(await refusals(PACKAGE, all, anyFolder)).toEqual(held(other));
		const anyText = await copyWith(
			DISCOVERY,
			"built(rel) && TYPE_ONLY.test(input.checkout.readText(rel))",
			"built(rel)",
		);
		expect(await refusals(PACKAGE, all, anyText)).toEqual(held(beside));
		const last = (repo: TempRepo): void => {
			repo.ignore("dist");
			writeFileSync(path.join(repo.outside, "x.json"), TYPE);
			repo.hardlink(own, path.join("..", "outside", "x.json"));
		};
		expect(await refusals(PACKAGE, {}, { last })).toEqual([`${own} (hardlink)`]);
	}, 240_000);

	it("is held as anywhere where it is a link or a hard link", async () => {
		const links = (repo: TempRepo): void => {
			repo.ignore("dist");
			writeFileSync(path.join(repo.outside, "x.mjs"), NOTHING);
			repo.hardlink("packages/s/dist/index.mjs", path.join("..", "outside", "x.mjs"));
			repo.link("packages/s/dist/node_modules", repo.outside, "junction");
		};
		const held = ["packages/s/dist/index.mjs (hardlink)", "packages/s/dist/node_modules (link)"];
		expect(await refusals(PACKAGE, {}, { last: links })).toEqual(held);
		const anyKind = await copyWith(REFERENCES, 'const made = kind === "file" && ', "const made = ");
		expect(await refusals(PACKAGE, {}, { ...anyKind, last: links })).toEqual([held[1]]);
		const away = (repo: TempRepo): void => {
			repo.ignore("dist");
			repo.link("packages/s/dist", repo.outside, "junction");
		};
		expect(await refusals(PACKAGE, {}, { last: away })).toContain("packages/s/dist (link)");
	}, 240_000);

	it("counts as missing under each name a load tries, and as listed where git doesn't ignore it", async () => {
		// Not tsdown's build, which refuses a listed file in the folder it empties.
		const files = {
			"packages/s/package.json": manifest("s", { build: "node scripts/build.ts" }),
			"packages/s/scripts/build.ts": NOTHING,
			"packages/s/test/addon.mjs":
				'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);\nload("../dist/x");\nload("../dist/y.node");\nload("../dist/z.json");\n',
		};
		const addon = "packages/s/dist/x.node";
		expect(await refusals(files)).toEqual([]);
		const built = { [addon]: "", "packages/s/dist/y.node": "", "packages/s/dist/z.json": "{}\n" };
		expect(await refusals(files, built)).toEqual([]);
		const last = (repo: TempRepo): void => repo.write(addon, "");
		expect(await refusals(files, {}, { last })).toEqual([`${addon} (unsupported)`]);
		const anyFile = await copyWith(
			REFERENCES,
			"&& !this.#listed(rel) && this.#built",
			"&& this.#built",
		);
		expect(await refusals(files, {}, { ...anyFile, last })).toEqual([]);
	}, 240_000);

	it("stays refused where Rust source includes it", async () => {
		const files = {
			...PACKAGE,
			"packages/s/src/lib.rs": 'include!("../dist/x.rs");\n',
		};
		const ignored = { "packages/s/dist/x.rs": "" };
		expect(await refusals(files, ignored)).toEqual(["packages/s/dist/x.rs (unlisted)"]);
		const every = await copyWith(
			REFERENCES,
			"lenient ? buildOutput(input) : undefined",
			"buildOutput(input)",
		);
		expect(await refusals(files, ignored, every)).toEqual([]);
	}, 240_000);

	it("counts as missing where a script starts node with it", async () => {
		const files = {
			...PACKAGE,
			"packages/s/package.json": manifest("s", { build: "tsdown", go: "node dist/index.mjs" }),
		};
		const held = ["packages/s/package.json (unsupported)"];
		expect(await refusals(files)).toEqual(held);
		expect(await refusals(files, BUILD)).toEqual(held);
		const node = await copyWith(GATE, "input.unreviewed, buildOutput(input)", "input.unreviewed");
		expect(await refusals(files, BUILD, node)).toEqual(["packages/s/dist/index.mjs (unlisted)"]);
	}, 240_000);
});
