import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// This package's src takes the hub's runtime values only through its ports, so the hub's classes,
// brands and module state stay one copy. Every edge into the hub must be a whole type-only
// declaration, which leaves nothing to load at run time.

const src = path.resolve(import.meta.dirname, "../src");
const hub = realpathSync(path.resolve(import.meta.dirname, "../../hub"));
const NAME = String.raw`[A-Za-z_$][\w$]*`;
// A declaration from its start to its specifier's opening quote.
const TYPE_ONLY: readonly RegExp[] = [
	String.raw`^import\s+type\s*\{[^}]*\}\s*from\s*$`,
	String.raw`^import\s+type\s+\*\s*as\s+${NAME}\s+from\s*$`,
	String.raw`^import\s+type\s+${NAME}\s+from\s*$`,
	String.raw`^export\s+type\s*\{[^}]*\}\s*from\s*$`,
	String.raw`^export\s+type\s*\*(?:\s*as\s+${NAME})?\s*from\s*$`,
].map((source) => new RegExp(source));
const DECLARATION = /^([ \t]*)(?:import|export)\b/gm;
// A quoted specifier after from, import, import( or require(.
const EDGE = /(\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'`])((?:(?!\2)[^\n])*)\2/g;
const LOAD = /\b(?:import|require)\s*\(/g;
const LITERAL_ARGUMENT = /^\s*(["'])(?:(?!\1)[^\\\n])*\1\s*[,)]/;
const STRING = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const ABSOLUTE = /^(?:[\\/]|(?!node:)[A-Za-z][A-Za-z\d+.-]*:)/;
const RELATIVE = /^\.\.?\//;

function inHub(place: string): boolean {
	const inside = path.relative(hub, place);
	return !(inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside));
}

function namesHub(file: string, specifier: string): boolean {
	if (/^@draftyak\/hub(?:\/|$)/.test(specifier)) return true;
	if (!RELATIVE.test(specifier)) return false;
	const target = path.resolve(path.dirname(file), specifier);
	return inHub(target) || (existsSync(target) && inHub(realpathSync(target)));
}

interface Scan {
	readonly problems: readonly string[];
	readonly typeOnly: number;
}

function scan(file: string, text: string): Scan {
	const problems: string[] = [];
	const seen = new Set<number>();
	let typeOnly = 0;
	const at = (index: number): string =>
		`${path.basename(file)}:${text.slice(0, index).split("\n").length}`;
	const starts = [...text.matchAll(DECLARATION)].map(
		(match) => match.index + (match[1] ?? "").length,
	);
	for (const match of text.matchAll(EDGE)) {
		const [, lead = "", , specifier = ""] = match;
		const quote = match.index + lead.length;
		seen.add(quote);
		if (specifier.includes("\\")) problems.push(`${at(quote)}: an escaped specifier`);
		else if (ABSOLUTE.test(specifier)) problems.push(`${at(quote)}: an absolute specifier`);
		else if (RELATIVE.test(specifier) && specifier.split("/").includes("node_modules"))
			problems.push(`${at(quote)}: a relative path through node_modules`);
		else if (namesHub(file, specifier)) {
			const start = starts.filter((index) => index < quote).at(-1);
			const declaration = start === undefined ? "" : text.slice(start, quote);
			if (lead.startsWith("from") && TYPE_ONLY.some((form) => form.test(declaration))) typeOnly++;
			else problems.push(`${at(quote)}: a runtime import of ${specifier}`);
		}
	}
	for (const match of text.matchAll(LOAD)) {
		if (!LITERAL_ARGUMENT.test(text.slice(match.index + match[0].length)))
			problems.push(`${at(match.index)}: a computed ${match[0].replace(/[\s(]/g, "")}()`);
	}
	for (const match of text.matchAll(/\bcreateRequire\b/g))
		problems.push(`${at(match.index)}: createRequire`);
	for (const match of text.matchAll(STRING)) {
		const value = match[2] ?? "";
		if (!seen.has(match.index) && namesHub(file, value))
			problems.push(`${at(match.index)}: a string naming ${value}`);
	}
	return { problems, typeOnly };
}

describe("the hub, from this package's src", () => {
	it("is imported as types only", () => {
		const files = readdirSync(src, { recursive: true, encoding: "utf8" })
			.filter((name) => /\.[cm]?[jt]sx?$/.test(name))
			.map((name) => path.join(src, name));
		expect(files.map((file) => path.relative(src, file).replaceAll(path.sep, "/"))).toEqual(
			expect.arrayContaining(["boundary.ts", "broker.ts", "verifier.ts"]),
		);
		const scans = files.map((file) => scan(file, readFileSync(file, "utf8")));
		expect(scans.flatMap((result) => result.problems)).toEqual([]);
		expect(scans.reduce((count, result) => count + result.typeOnly, 0)).toBeGreaterThan(0);
	});

	it("is refused on every runtime path in, and on nothing else", () => {
		const file = path.join(src, "sample.ts");
		const backslash = String.fromCharCode(92);
		const refused = [
			'import { refuse } from "../../hub/src/plugins/broker/ai/types.ts";',
			'import { ProviderHttpError } from "@draftyak/hub";',
			'import { type ProviderHttpError } from "@draftyak/hub";',
			"import type from '@draftyak/hub';",
			'import "../../hub/src/index.ts";',
			'export { createProviderHttpBroker } from "@draftyak/hub";',
			'export * from "../../hub/src/index.ts";',
			'export type { A } from "a"; export * from "@draftyak/hub";',
			'/* a */ import { x } from "../../hub/src/x.ts";',
			'const hub = await import("@draftyak/hub");',
			'const hub = require("../../../apps/hub/src/index.ts");',
			"const hub = await import(`@draftyak/hub`);",
			'const name = "@draftyak/hub";\nconst hub = await import(name);',
			'import { createRequire } from "node:module";\nconst load = createRequire(import.meta.url);',
			`import { x } from "@draftyak${backslash}u002fhub";`,
			'import { x } from "../node_modules/@draftyak/hub/src/index.ts";',
			'import { x } from "/dev/hub/src/index.ts";',
			'import type { A } from "a";\nconst place = "../../hub/src/x.ts";',
		];
		for (const text of refused) expect(scan(file, text).problems, text).not.toEqual([]);
		const allowed = [
			'import type { ProviderHttpError } from "@draftyak/hub";',
			'import type {\n\tAiProfileRegistration,\n\tAiVerifierInput,\n} from "../../hub/src/plugins/broker/ai/index.ts";',
			'import type * as hub from "@draftyak/hub";',
			'export type { CredentialBinding } from "@draftyak/hub";',
			'import { canonicalize } from "@draftyak/protocol/jcs";',
			'import { siwcBoundary } from "./boundary.ts";',
			'import { verify } from "@draftyak/hub-siwc/verifier";',
			'const fs = await import("node:fs");',
		];
		for (const text of allowed) expect(scan(file, text).problems, text).toEqual([]);
		expect(scan(file, allowed.join("\n")).typeOnly).toBe(4);
	});
});
