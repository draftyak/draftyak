import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { installTool, mutatedLibrary } from "../test/temp-repo.ts";
import { capture, SpawnRefusedError } from "./spawn.ts";
import {
	biomeTool,
	resolveBiome,
	resolvePnpm,
	resolveTurbo,
	type Tool,
	telemetryOff,
	turboTool,
} from "./tools.ts";

const root = path.resolve(import.meta.dirname, "..", "..", "..");
const binaries: [string, (root: string) => string][] = [
	["turbo", resolveTurbo],
	["@biomejs/biome", resolveBiome],
];

describe("tool resolution", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "draftyak-verify-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it.each(binaries)(
		"runs %s as the native executable from its platform package",
		async (_, resolve) => {
			const binary = resolve(root);
			expect(path.isAbsolute(binary)).toBe(true);
			if (process.platform === "win32") expect(binary).toMatch(/\.exe$/i);
			const result = await capture(
				{ command: binary, args: ["--version"] },
				{ env: { ...process.env, ...telemetryOff } },
			);
			expect(result.code).toBe(0);
			expect(result.stdout).toMatch(/\d+\.\d+\.\d+/);
		},
	);

	it.each(binaries)("asks for pnpm install when %s is missing", (name, resolve) => {
		expect(() => resolve(dir)).toThrow(new RegExp(`^${name}: .+; run pnpm install$`));
	});

	it("runs pnpm as process.execPath plus npm_execpath", () => {
		const script = path.join(dir, "pnpm", "bin", "pnpm.mjs");
		expect(resolvePnpm({ npm_execpath: script })).toEqual({
			command: process.execPath,
			args: [script],
		});
	});

	it("refuses a .cmd npm_execpath", () => {
		expect(() => resolvePnpm({ npm_execpath: path.join(dir, "pnpm.cmd") })).toThrow(
			SpawnRefusedError,
		);
	});

	it("holds turbo and Biome at the versions the root manifest pins", () => {
		const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
			devDependencies: Record<string, string>;
		};
		const pinned = [manifest.devDependencies.turbo, manifest.devDependencies["@biomejs/biome"]];
		expect([turboTool().version, biomeTool().version]).toEqual(pinned);
	});

	it("falls back to the pnpm package beside a pnpm shim on PATH", () => {
		const bin = path.join(dir, "global");
		const scripts = path.join(bin, "node_modules", "pnpm", "bin");
		mkdirSync(scripts, { recursive: true });
		for (const file of ["pnpm.cjs", "pnpm.mjs"]) writeFileSync(path.join(scripts, file), "");
		writeFileSync(path.join(bin, "pnpm.cmd"), "");
		expect(resolvePnpm({ PATH: bin })).toEqual({
			command: process.execPath,
			args: [path.join(scripts, "pnpm.mjs")],
		});
	});

	it("skips directory entries when finding pnpm on PATH", () => {
		const first = path.join(dir, "directory-candidates");
		mkdirSync(path.join(first, "node_modules", "pnpm", "bin", "pnpm.mjs"), { recursive: true });
		mkdirSync(path.join(first, process.platform === "win32" ? "pnpm.exe" : "pnpm"));

		const second = path.join(dir, "regular-candidate");
		const script = path.join(second, "node_modules", "pnpm", "bin", "pnpm.mjs");
		mkdirSync(path.dirname(script), { recursive: true });
		writeFileSync(script, "");

		expect(resolvePnpm({ Path: [first, second].join(path.delimiter) })).toEqual({
			command: process.execPath,
			args: [script],
		});
	});
});

// turbo and Biome as pnpm installs them in a root of its own, and the forms of that root that give
// their lookup another file: the tool is taken only from its reviewed version's folders.
describe("turbo and Biome from their reviewed folders only", () => {
	const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-tools-")));
	afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
	const TOOLS: readonly (readonly [string, Tool, "resolveTurbo" | "resolveBiome"])[] = [
		["turbo", turboTool(), "resolveTurbo"],
		["@biomejs/biome", biomeTool(), "resolveBiome"],
	];
	const resolvers = { resolveTurbo, resolveBiome };
	const copies = path.join(base, "copies");
	mkdirSync(copies);
	let roots = 0;
	const put = (root: string, rel: string, text: string): string => {
		const file = path.join(root, ...rel.split("/"));
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
		return file;
	};
	const linked = (target: string, at: string): void => {
		mkdirSync(path.dirname(at), { recursive: true });
		symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
	};
	// A root with `manifest` and the tool installed at `versions`; the path of the installed binary.
	function rootWith(tool: Tool, manifest: object, versions = {}): [string, string] {
		const root = path.join(base, `root-${++roots}`);
		put(root, "package.json", `${JSON.stringify(manifest)}\n`);
		return [root, installTool(root, tool, (file) => writeFileSync(file, "installed\n"), versions)];
	}
	const same = (a: string, b: string): boolean => realpathSync.native(a) === realpathSync.native(b);

	it.each(TOOLS)(
		"resolves %s from its reviewed folders for a root of another name, or of its name without exports",
		(_name, tool, resolver) => {
			for (const name of ["fixture", tool.name]) {
				const [root, installed] = rootWith(tool, { name, private: true });
				expect([name, same(resolvers[resolver](root), installed)]).toEqual([name, true]);
			}
		},
	);

	// Each builds a root where the tool is installed, and gives the file its lookup reaches there.
	const FORMS: readonly (readonly [string, (tool: Tool) => [string, string]])[] = [
		[
			"a root of its name that exports its ./package.json",
			(tool) => {
				const exports = { "./package.json": "./docs/tool/package.json" };
				const [root] = rootWith(tool, { name: tool.name, private: true, exports });
				const own = { name: tool.platform, exports: { [`./${tool.binary}`]: `./${tool.binary}` } };
				put(root, "docs/tool/package.json", `${JSON.stringify(own)}\n`);
				return [root, put(root, `docs/tool/${tool.binary}`, "checkout\n")];
			},
		],
		[
			"a root dependency on a workspace package of its name",
			(tool) => {
				const [root] = rootWith(tool, { name: "fixture", private: true });
				const link = path.join(root, "node_modules", ...tool.name.split("/"));
				rmSync(link);
				linked(path.join(root, "packages", "tool"), link);
				put(root, "packages/tool/package.json", `${JSON.stringify({ name: tool.name })}\n`);
				put(root, "packages/native/package.json", `${JSON.stringify({ name: tool.platform })}\n`);
				const native = path.join(
					root,
					"packages",
					"tool",
					"node_modules",
					...tool.platform.split("/"),
				);
				linked(path.join(root, "packages", "native"), native);
				return [root, put(root, `packages/native/${tool.binary}`, "checkout\n")];
			},
		],
		[
			"its platform package at another version",
			(tool) => rootWith(tool, { name: "fixture", private: true }, { platform: "0.0.1" }),
		],
		[
			"its own package at another version",
			(tool) => rootWith(tool, { name: "fixture", private: true }, { own: "0.0.1" }),
		],
	];
	const ROWS = TOOLS.flatMap(([name, tool, resolver]) =>
		FORMS.map(([form, build]) => [name, form, tool, resolver, build] as const),
	);

	it.each(ROWS)("refuses %s for %s, in one line", (_name, _form, tool, resolver, build) => {
		const [root] = build(tool);
		const line = `${tool.name}: not the reviewed ${tool.name}@${tool.version} from node_modules/.pnpm; nothing was started`;
		expect(() => resolvers[resolver](root)).toThrow(new Error(line));
	});

	// A copy of the library whose lookup takes any folder, as before: each form reaches its file.
	let unheld: Promise<typeof resolvers> | undefined;
	it.each(ROWS)(
		"resolves %s for %s to that file once any folder is taken",
		async (_name, _form, tool, resolver, build) => {
			unheld ??= (async () => {
				const at = mutatedLibrary(copies, [
					{ file: "tools/verify/lib/tools.ts", from: "if (!own || !native) {", to: "if (false) {" },
				]);
				return (await import(at("tools/verify/lib/tools.ts"))) as typeof resolvers;
			})();
			const [root, reached] = build(tool);
			const resolve = (await unheld)[resolver];
			expect(same(resolve(root), reached)).toBe(true);
		},
	);

	it("refuses the first form with a copy of the library as it is", async () => {
		const at = mutatedLibrary(copies, []);
		const copy = (await import(at("tools/verify/lib/tools.ts"))) as typeof resolvers;
		const [, build] = FORMS[0] ?? [];
		if (build === undefined) throw new Error("no form");
		const [root] = build(turboTool());
		expect(() => copy.resolveTurbo(root)).toThrow(/^turbo: not the reviewed turbo@/);
	});
});
