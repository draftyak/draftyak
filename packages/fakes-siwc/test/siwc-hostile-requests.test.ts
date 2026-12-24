import { readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { targetOf } from "@draftyak/fakes/target";
import { describe, expect, it } from "vitest";
import { type SiwcRequestCase, siwcHostileTable } from "../src/siwc-hostile-requests.ts";

// An import, a dynamic import, a re-export or a require gives the table a dependency. Each one is
// from and a string, import and a string or a parenthesis, or require and a parenthesis, with only
// whitespace or whole comments between the two, anywhere in the source.
const GAP = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//.*(?!.))*`;
const MODULE_EDGES: readonly RegExp[] = [
	new RegExp(String.raw`\bfrom${GAP}["'\`]`),
	new RegExp(String.raw`\bimport${GAP}["'\`(]`),
	new RegExp(String.raw`\brequire${GAP}\(`),
];

// A fake on the API's host that knows its routes and fields and the consumer's schema, but not the
// hub's pin or DraftRequest. It serves only the models on its list, which holds the table's pin
// model alone, and judges a body sent as bytes by its spelling, then by its value as JSON.parse
// reads it. A case reaches it in memory as the Request built from its method, URL and headers: a
// method's case and a URL's dot segments and padding are gone, its fragment and every header stay,
// and a case for another host goes elsewhere. A GET's body, which a Request can't hold, is read
// beside it.
const SCHEMA = {
	type: "object",
	properties: { body: { type: "string" } },
	required: ["body"],
	additionalProperties: false,
};
const ROUTES = { draft: ["POST", "/v1/responses"], models: ["GET", "/v1/models"] } as const;
const JSON_TYPE = /^application\/json\s*(?:;\s*charset\s*=\s*"?utf-8"?)?$/i;
const FIELDS = ["model", "instructions", "input", "text", "reasoning", "stream", "store"];
const EFFORTS: readonly unknown[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Another way a fake can receive or read a case; the flags follow the default.
interface View {
	/** "url string": route on the URL string's raw target, as a fake handed the string does. */
	readonly target?: "request" | "url string";
	/** false: a GET's body, which only a raw socket carries, doesn't reach the fake. */
	readonly getBody?: boolean;
	/** "first": the fake reads a repeated name's first value, where JSON.parse takes its last. */
	readonly repeated?: "last" | "first";
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactly(value: unknown, names: readonly string[]): value is Record<string, unknown> {
	return (
		record(value) &&
		Object.keys(value).length === names.length &&
		names.every((name) => Object.hasOwn(value, name))
	);
}

// Reads JSON text that JSON.parse takes, keeping the first of a repeated name.
function firstWins(text: string): unknown {
	const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/g) ?? [];
	let at = 0;
	const next = (): string => {
		at += 1;
		return tokens[at - 1] ?? "";
	};
	const value = (): unknown => {
		const token = next();
		if (token === "[") {
			const items: unknown[] = [];
			if (tokens[at] === "]") next();
			else
				do {
					items.push(value());
				} while (next() === ",");
			return items;
		}
		if (token !== "{") return JSON.parse(token);
		const members: Record<string, unknown> = {};
		if (tokens[at] === "}") next();
		else
			do {
				const name = String(JSON.parse(next()));
				next();
				const item = value();
				if (!Object.hasOwn(members, name))
					Object.defineProperty(members, name, {
						value: item,
						enumerable: true,
						writable: true,
						configurable: true,
					});
			} while (next() === ",");
		return members;
	};
	return value();
}

function parsed(
	bytes: Uint8Array,
	repeated: View["repeated"] = "last",
): { readonly value: unknown } | undefined {
	try {
		const text = strict.decode(bytes);
		const value: unknown = JSON.parse(text);
		return { value: repeated === "first" ? firstWins(text) : value };
	} catch {
		return undefined;
	}
}

// A fault the body's fields and values show without the hub's pin and DraftRequest.
function fieldFault(body: unknown): boolean {
	const value: unknown = JSON.parse(JSON.stringify(body));
	if (!record(value) || Object.keys(value).some((name) => !FIELDS.includes(name))) return true;
	const { model, instructions, input, text, reasoning, stream, store } = value;
	const message: unknown = Array.isArray(input) && input.length === 1 ? input[0] : undefined;
	const format: unknown = exactly(text, ["format"]) ? text.format : undefined;
	return !(
		store === false &&
		stream === true &&
		typeof model === "string" &&
		typeof instructions === "string" &&
		exactly(message, ["role", "content"]) &&
		message.role === "user" &&
		typeof message.content === "string" &&
		exactly(format, ["type", "name", "strict", "schema"]) &&
		format.type === "json_schema" &&
		format.name === "draft_output" &&
		format.strict === true &&
		isDeepStrictEqual(format.schema, SCHEMA) &&
		(reasoning === undefined ||
			(exactly(reasoning, ["effort"]) && EFFORTS.includes(reasoning.effort)))
	);
}

// The check by which the fake refuses a case with a 400 or 403, or undefined where it serves the
// case or never sees it.
function fakeRefusal(
	{ binding, request }: SiwcRequestCase,
	models: readonly unknown[],
	view: View = {},
): string | undefined {
	if (request.candidate !== undefined) return undefined;
	let received: Request;
	try {
		received = new Request(request.url, {
			method: request.method,
			headers: request.headers as [string, string][],
		});
	} catch {
		return undefined;
	}
	const { method, headers } = received;
	const url = new URL(received.url);
	if (url.host !== "api.openai.com") return undefined;
	const target =
		view.target === "url string" ? targetOf(request.url) : url.href.slice(url.origin.length);
	const [routeMethod, routeTarget] = ROUTES[binding];
	if (method !== routeMethod || target !== routeTarget) return "route";
	if (binding === "models")
		return (view.getBody !== false &&
			(request.body !== undefined || request.bytes !== undefined)) ||
			headers.has("transfer-encoding") ||
			(headers.get("content-length") ?? "0") !== "0"
			? "model-list body"
			: undefined;
	if (!JSON_TYPE.test(headers.get("content-type") ?? "")) return "content type";
	const body =
		request.bytes === undefined ? { value: request.body } : parsed(request.bytes, view.repeated);
	if (body === undefined) return "bytes";
	if (fieldFault(body.value)) return request.bytes === undefined ? "field" : "parsed bytes";
	return record(body.value) && models.includes(body.value.model) ? undefined : "unlisted model";
}

// The sentences of the fakeRejects description that name any case, each with the case ids it names.
function flagSentences(ids: ReadonlySet<string>): (readonly [string[], string])[] {
	const source = readFileSync(
		path.resolve(import.meta.dirname, "../src/siwc-hostile-requests.ts"),
		"utf8",
	);
	const comment =
		/\/\*\*((?:[^*]|\*(?!\/))*)\*\/\s*readonly fakeRejects: boolean;/.exec(source)?.[1] ?? "";
	return comment
		.replace(/\s*\n\s*\*\s*/g, " ")
		.split(/(?<=\.)\s+/)
		.map(
			(sentence) =>
				[(sentence.match(/[\w-]+/g) ?? []).filter((word) => ids.has(word)), sentence] as const,
		)
		.filter(([named]) => named.length > 0);
}

describe("the shared hostile-request table", () => {
	it("is self-contained and spells no private backend URL", () => {
		const source = readFileSync(
			path.resolve(import.meta.dirname, "../src/siwc-hostile-requests.ts"),
			"utf8",
		);
		for (const edge of MODULE_EDGES) expect(source).not.toMatch(edge);
		expect(source).not.toMatch(/chatgpt\.com(?::\d+)?\/backend-/i);
	});

	it("counts every import, re-export and require form as a module edge", () => {
		const forms = [
			'import { hub } from "../../hub/src/x.ts";',
			'import type { Hub } from "x";',
			'import "x";',
			'const hub = await import("x");',
			'export * from "x";',
			'export * from"x";',
			'export { hub } from "x";',
			'export type { Hub } from "x";',
			'export * as hub from "../../hub/src/x.ts";',
			'export type * as hub from "x";',
			"export * as 'hub' from 'x';",
			'const hub = require("x");',
			// Spaced only where the grammar needs it, under any alias, or with comments between tokens.
			'export*from"x";',
			'export*as hub from"x";',
			'export{hub}from"x";',
			'export * as ĥub from "x";',
			String.raw`export * as \u0068ub from "x";`,
			"export { 'a}b' as hub } from 'x';",
			'/* c */ export * as hub from "../../hub/src/x.ts";',
			'/* c */ import { hub } from "../../hub/src/x.ts";',
			'export * from /* c */ "x";',
			'export { hub } from // c\n"x";',
			'const hub = await import /* c */ ("x");',
			'const hub = require /* c */ ("x");',
		];
		expect(forms.filter((line) => !MODULE_EDGES.some((edge) => edge.test(line)))).toEqual([]);
	});

	it("flags fakeRejects on each request a fake refuses on its own", () => {
		const table = siwcHostileTable({ schema: SCHEMA, canary: "dytestcanary0" });
		const models = [table.pin.model];
		const rows = table.cases.flatMap((entry) =>
			entry.kind === "request"
				? [{ id: entry.id, flagged: entry.fakeRejects, check: fakeRefusal(entry, models) }]
				: [],
		);
		const refusedBy = (check: string): string[] =>
			rows.filter((row) => row.check === check).map((row) => row.id);
		const misflagged = rows.filter((row) => row.flagged !== (row.check !== undefined));
		expect(misflagged.map((row) => row.id)).toEqual([]);
		expect(refusedBy("route")).toEqual([
			"origin-query",
			"origin-bare-query",
			"origin-fragment",
			"models-origin-fragment",
			"path-chat-completions",
			"path-response-by-id",
			"path-conversations",
			"path-trailing-slash",
			"path-uppercase-segment",
			"path-percent-encoded",
			"path-double-slash",
			"method-get-responses",
			"method-put",
			"method-patch",
			"method-delete",
			"method-head",
			"method-options",
			"models-post",
			"models-put",
			"models-patch",
			"models-delete",
			"models-head",
			"models-options",
			"models-query",
			"models-bare-query",
			"models-by-id",
			"models-trailing-slash",
			"models-path-percent-encoded",
			"models-path-double-slash",
			"canary-url-path",
			"canary-url-query",
		]);
		expect(refusedBy("model-list body")).toEqual([
			"models-body-object",
			"models-body-byte",
			"models-body-space",
			"models-content-length",
			"models-transfer-encoding",
		]);
		expect(refusedBy("content type")).toEqual([
			"content-type-other",
			"content-type-missing",
			"header-case-duplicate",
		]);
		expect(refusedBy("bytes")).toEqual([
			"body-empty",
			"body-not-utf8",
			"body-bom",
			"body-trailing-text",
		]);
		expect(refusedBy("parsed bytes")).toEqual(["body-too-deep", "body-number-out-of-range"]);
		expect(refusedBy("field")).toHaveLength(98);
		expect(refusedBy("unlisted model")).toEqual([
			"model-not-pin",
			"model-suffix",
			"model-upper",
			"canary-model-value",
		]);
	});

	it("names the cases whose answer turns on how a fake receives or reads them", () => {
		const table = siwcHostileTable({ schema: SCHEMA, canary: "dytestcanary0" });
		const models = [table.pin.model];
		const requests = table.cases.filter(
			(entry): entry is SiwcRequestCase => entry.kind === "request",
		);
		const otherwise = (view: View): string[] =>
			requests
				.filter((entry) => fakeRefusal(entry, models, view) !== fakeRefusal(entry, models))
				.map(({ id }) => id);
		const repeated = otherwise({ repeated: "first" });
		const urlString = otherwise({ target: "url string" });
		const rawSocket = otherwise({ getBody: false });
		expect(repeated).toEqual([
			"body-duplicate-key",
			"body-duplicate-nested-key",
			"body-duplicate-escaped-key",
		]);
		expect(urlString).toEqual([
			"origin-trailing-space",
			"models-origin-trailing-space",
			"path-dot-segment",
			"models-dot-segment",
		]);
		expect(rawSocket).toEqual(["models-body-object", "models-body-byte", "models-body-space"]);
		// Each in a sentence of its own that states its rule, beside the flags that hold only in
		// memory.
		expect(flagSentences(new Set(requests.map(({ id }) => id)))).toEqual([
			[
				repeated,
				expect.stringMatching(
					/takes the last value of a repeated name: the fake serves .* by that rule\.$/,
				),
			],
			[
				[
					"origin-fragment",
					"models-origin-fragment",
					"models-content-length",
					"models-transfer-encoding",
				],
				expect.stringMatching(/^Over a socket, .* hold only in memory\.$/),
			],
			[
				rawSocket,
				expect.stringMatching(
					/^A GET's body reaches a fake only over a raw socket, .* hold only there\.$/,
				),
			],
			[
				urlString,
				expect.stringMatching(
					/URL string .* routes on the string's raw target, .* refuses .*, with a 403 for the route\.$/,
				),
			],
		]);
	});

	it("refuses a canary that isn't 8 to 64 lower-case letters and digits", () => {
		for (const bad of ["ABCDEFGH", "short", "dytest canary", "dytest-canary", "x".repeat(65)])
			expect(() => siwcHostileTable({ schema: { type: "object" }, canary: bad })).toThrow(
				TypeError,
			);
	});
});
