import { describe, expect, it } from "vitest";
import { assertHubRelativeImports, HubModuleClosureError } from "../src/hub-module-closure.ts";

const encoder = new TextEncoder();
const fixedMessage = "Invalid staged Hub relative module closure";
type ModuleLookup = Pick<ReadonlyMap<string, Uint8Array>, "has" | "get">;

function modules(sources: Readonly<Record<string, string | Uint8Array>>): Map<string, Uint8Array> {
	return new Map<string, Uint8Array>(
		Object.entries(sources).map(([file, source]): [string, Uint8Array] => [
			file,
			typeof source === "string" ? encoder.encode(source) : source,
		]),
	);
}

function complete(): Map<string, Uint8Array> {
	return modules({
		"hub.mjs": 'import { part } from "./chunks/part.mjs"; export { part };',
		"chunks/part.mjs": 'import { leaf } from "./leaf.mjs"; export const part = leaf;',
		"chunks/leaf.mjs": 'export const leaf = "DYTEST complete relative closure";',
	});
}

function refuse(files: ModuleLookup, entry = "hub.mjs"): void {
	let failure: unknown;
	try {
		assertHubRelativeImports(files, entry);
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(HubModuleClosureError);
	expect(failure).toMatchObject({ message: fixedMessage });
}

describe("staged Hub relative module closure", () => {
	it("accepts a complete importer-relative static module graph", () => {
		expect(() => assertHubRelativeImports(complete())).not.toThrow();
	});

	it("rejects a missing direct dependency in an otherwise populated module map", () => {
		const files = complete();
		files.delete("chunks/part.mjs");
		refuse(files);
	});

	it("rejects a missing nested dependency relative to its importing module", () => {
		const files = complete();
		files.delete("chunks/leaf.mjs");
		refuse(files);
	});

	it("accepts cycles without requiring execution or an acyclic graph", () => {
		const files = modules({
			"hub.mjs": 'import "./part.mjs"; export const entry = "DYTEST cycle";',
			"part.mjs": 'import "./hub.mjs"; export const part = "DYTEST cycle";',
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});

	it("resolves query and fragment references to the same inventoried file", () => {
		const files = modules({
			"hub.mjs": 'import "./part.mjs?mode=DYTEST#selected";',
			"part.mjs": 'export const part = "DYTEST query and fragment";',
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});

	it("resolves percent-encoded filename characters", () => {
		const files = modules({
			"hub.mjs": 'import "./part%20name.mjs";',
			"part name.mjs": 'export const part = "DYTEST encoded filename";',
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});

	it("encodes a literal-percent importer base once and decodes its target once", () => {
		const files = modules({
			"entry%20/hub.mjs": 'import "./part%2520name.mjs";',
			"entry%20/part%20name.mjs": 'export const part = "DYTEST literal-percent filenames";',
		});
		expect(() => assertHubRelativeImports(files, "entry%20/hub.mjs")).not.toThrow();
	});

	it("ignores import-looking strings, templates and comments", () => {
		const files = modules({
			"hub.mjs": [
				'// import "./absent-comment.mjs";',
				'/* export * from "./absent-block-comment.mjs"; */',
				"const snippet = 'import \"./absent-string.mjs\";';",
				'const template = `export * from "./absent-template.mjs";`;',
				"export { snippet, template };",
			].join("\n"),
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});

	it("parses fixture code without executing it", () => {
		const marker = "__draftyakHubModuleClosureExecuted";
		const before = Object.getOwnPropertyDescriptor(globalThis, marker);
		const files = modules({
			"hub.mjs": [
				'globalThis.__draftyakHubModuleClosureExecuted = "DYTEST must not execute";',
				'throw new Error("DYTEST source must remain unexecuted");',
			].join("\n"),
		});
		try {
			expect(() => assertHubRelativeImports(files)).not.toThrow();
			expect(Object.getOwnPropertyDescriptor(globalThis, marker)).toEqual(before);
		} finally {
			if (before === undefined) Reflect.deleteProperty(globalThis, marker);
			else Object.defineProperty(globalThis, marker, before);
		}
	});

	it("accepts a selected nested entry without rebasing it to the map root", () => {
		const files = modules({
			"entry/hub.mjs": 'import "../shared/part.mjs";',
			"shared/part.mjs": 'export const part = "DYTEST nested entry";',
		});
		expect(() => assertHubRelativeImports(files, "entry/hub.mjs")).not.toThrow();
	});

	const reexports = [
		["named re-export", 'export { part } from "./part.mjs";'],
		["export-all", 'export * from "./part.mjs";'],
	] as const;
	it.each(reexports)("accepts a complete %s edge", (_label, code) => {
		const files = modules({
			"hub.mjs": code,
			"part.mjs": 'export const part = "DYTEST relative re-export";',
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});
	it.each(reexports)("rejects a missing %s edge", (_label, code) => {
		refuse(modules({ "hub.mjs": code }));
	});

	const literalDynamicImports = [
		["string literal", 'import("./part.mjs")'],
		["no-substitution template", "import(`./part.mjs`)"],
	] as const;
	it.each(literalDynamicImports)("accepts a complete dynamic %s edge", (_label, expression) => {
		const files = modules({
			"hub.mjs": `export const load = () => ${expression};`,
			"part.mjs": 'export const part = "DYTEST literal dynamic edge";',
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});
	it.each(literalDynamicImports)("rejects a missing dynamic %s edge", (_label, expression) => {
		refuse(modules({ "hub.mjs": `export const load = () => ${expression};` }));
	});

	it("checks literal imports in CommonJS-compatible .js with top-level return and new.target", () => {
		const files = modules({
			"hub.mjs": 'import "./common.js";',
			"common.js": 'if (new.target) return; module.exports = () => import("./leaf.mjs");',
			"leaf.mjs": 'export const leaf = "DYTEST CommonJS-compatible relative edge";',
		});
		expect(() => assertHubRelativeImports(files)).not.toThrow();
	});

	it("rejects missing literal imports after the CommonJS-compatible .js parse fallback", () => {
		refuse(
			modules({
				"hub.mjs": 'import "./common.js";',
				"common.js": 'if (new.target) return; module.exports = () => import("./leaf.mjs");',
			}),
		);
	});

	it("keeps top-level return invalid in an explicitly .mjs module", () => {
		refuse(
			modules({
				"hub.mjs": 'return; import("./leaf.mjs");',
				"leaf.mjs": 'export const leaf = "DYTEST invalid module return control";',
			}),
		);
	});

	it("rejects a missing selected entry", () => {
		refuse(modules({ "part.mjs": 'export const part = "DYTEST no entry";' }));
	});

	const unsafeReferences = [
		["current directory", 'import ".";'],
		["parent directory", 'import "..";'],
		["root escape", 'import "../outside.mjs";'],
		["encoded root escape", 'import "./%2e%2e/outside.mjs";'],
		["encoded slash", 'import "./chunks%2fleaf.mjs";'],
		["encoded backslash", 'import "./chunks%5cleaf.mjs";'],
		["literal backslash", String.raw`import ".\\leaf.mjs";`],
		["escaped NUL", String.raw`import "./leaf\u0000.mjs";`],
		["encoded NUL", 'import "./leaf%00.mjs";'],
	] as const;
	it.each(unsafeReferences)("rejects %s without exposing source", (_label, code) => {
		refuse(
			modules({
				"hub.mjs": code,
				"outside.mjs": 'export const part = "DYTEST inside map, outside URL root";',
				"chunks/leaf.mjs": 'export const part = "DYTEST decoded separator";',
				"leaf.mjs": 'export const part = "DYTEST invalid reference control";',
			}),
		);
	});

	it("uses a fixed bounded error for invalid module syntax", () => {
		refuse(modules({ "hub.mjs": 'export const = "DYTEST syntax must not be echoed";' }));
	});

	it("uses a fixed bounded error for invalid UTF-8", () => {
		refuse(modules({ "hub.mjs": new Uint8Array([0xc3, 0x28]) }));
	});

	it("never reads unreachable JavaScript or binary payloads", () => {
		const files = complete();
		const bombs = new Set(["unreachable-invalid.mjs", "unreachable-large.bin"]);
		const reads: string[] = [];
		const lookup: ModuleLookup = {
			has(file) {
				return files.has(file) || bombs.has(file);
			},
			get(file) {
				reads.push(file);
				if (bombs.has(file)) throw new Error("DYTEST unreachable payload read");
				return files.get(file);
			},
		};
		expect(() => assertHubRelativeImports(lookup)).not.toThrow();
		expect(reads).not.toContain("unreachable-invalid.mjs");
		expect(reads).not.toContain("unreachable-large.bin");
		expect(new Set(reads)).toEqual(new Set(files.keys()));
	});

	it("reads shared JavaScript once across a diamond and a cycle", () => {
		const files = modules({
			"hub.mjs": 'import "./left.mjs"; import "./right.mjs";',
			"left.mjs": 'import "./shared.mjs";',
			"right.mjs": 'import "./shared.mjs";',
			"shared.mjs": 'import "./hub.mjs";',
		});
		const reads = new Map<string, number>();
		const lookup: ModuleLookup = {
			has: (file) => files.has(file),
			get(file) {
				reads.set(file, (reads.get(file) ?? 0) + 1);
				return files.get(file);
			},
		};
		expect(() => assertHubRelativeImports(lookup)).not.toThrow();
		for (const file of files.keys()) expect(reads.get(file)).toBe(1);
	});

	it.each(["part.mjs", "payload.json"])(
		"rejects a declared %s whose lazy read returns no bytes",
		(target) => {
			const files = modules({ "hub.mjs": `import "./${target}";` });
			const lookup: ModuleLookup = {
				has: (file) => files.has(file) || file === target,
				get: (file) => files.get(file),
			};
			refuse(lookup);
		},
	);

	it.each(["hub.mjs", "part.mjs"])(
		"refuses undeclared %s before attempting a byte lookup",
		(undeclared) => {
			const files = modules({
				"hub.mjs": 'import "./part.mjs";',
				"part.mjs": 'export const part = "DYTEST available bytes are not membership";',
			});
			const reads: string[] = [];
			const lookup: ModuleLookup = {
				has: (file) => file !== undeclared && files.has(file),
				get(file) {
					reads.push(file);
					return files.get(file);
				},
			};
			refuse(lookup);
			expect(reads).not.toContain(undeclared);
		},
	);

	it.each(["has", "get"])("bounds a throwing lazy lookup %s callback", (operation) => {
		const files = modules({
			"hub.mjs": 'import "./part.mjs";',
			"part.mjs": 'export const part = "DYTEST guarded read";',
		});
		const lookup: ModuleLookup = {
			has(file) {
				if (file === "part.mjs" && operation === "has")
					throw new Error("DYTEST metadata exception must not escape");
				return files.has(file);
			},
			get(file) {
				if (file === "part.mjs" && operation === "get")
					throw new Error("DYTEST byte-read exception must not escape");
				return files.get(file);
			},
		};
		refuse(lookup);
	});

	it("reads a declared non-JavaScript target once without parsing or certifying its format", () => {
		const files = modules({
			"hub.mjs": [
				'export const a = () => import("./payload.json");',
				'export const b = () => import("./payload.json?other#copy");',
			].join("\n"),
			"payload.json": '{"fixture":"DYTEST declared non-JavaScript bytes"}',
		});
		const reads = new Map<string, number>();
		const lookup: ModuleLookup = {
			has: (file) => files.has(file),
			get(file) {
				reads.set(file, (reads.get(file) ?? 0) + 1);
				return files.get(file);
			},
		};
		expect(() => assertHubRelativeImports(lookup)).not.toThrow();
		expect(reads.get("hub.mjs")).toBe(1);
		expect(reads.get("payload.json")).toBe(1);
	});

	it.each([false, true])("does not mutate caller-owned maps or bytes (missing=%s)", (missing) => {
		const files = complete();
		if (missing) files.delete("chunks/leaf.mjs");
		const before = [...files].map(([file, bytes]) => ({ file, bytes, contents: bytes.slice() }));
		if (missing) refuse(files);
		else expect(() => assertHubRelativeImports(files)).not.toThrow();
		expect([...files.keys()]).toEqual(before.map(({ file }) => file));
		for (const { file, bytes, contents } of before) {
			expect(files.get(file)).toBe(bytes);
			expect(files.get(file)).toEqual(contents);
		}
	});
});
