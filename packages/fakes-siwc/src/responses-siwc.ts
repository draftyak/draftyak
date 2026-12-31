import { isProxy } from "node:util/types";
import { type Clock, checkDelay, type Faults, wait } from "@draftyak/fakes/faults";
import { createRecorder, type Recorder } from "@draftyak/fakes/recorder";
import { RESPONSES_API_HOST, type ResponsesApiFake } from "@draftyak/fakes/responses-api";
import { createFake, type Fake } from "@draftyak/fakes/server";
import { rawTarget } from "@draftyak/fakes/target";
import { Hono } from "hono";
import { SIWC_AUTH_HOST, SIWC_AUTH_PLAN_SCOPE, type SiwcAuthFake } from "./siwc-auth.ts";

// A synthetic in-memory stand-in for the ChatGPT-plan route of api.openai.com, in the forms ADR
// 0009 and spike S7's notes record. Choices the evidence doesn't cover are fixture policy, never a
// claim about OpenAI's behaviour.

export const RESPONSES_SIWC_PATHS: {
	readonly responses: "/v1/responses";
	readonly models: "/v1/models";
} = Object.freeze({ responses: "/v1/responses", models: "/v1/models" });
/** The only request fields the plan route takes. */
export const RESPONSES_SIWC_FIELDS: readonly string[] = Object.freeze([
	"model",
	"instructions",
	"input",
	"text",
	"reasoning",
	"stream",
	"store",
]);
/** The fields the public docs name as unsupported under plan usage. */
export const RESPONSES_SIWC_UNSUPPORTED_FIELDS: readonly string[] = Object.freeze([
	"background",
	"conversation",
	"max_output_tokens",
	"max_tool_calls",
	"metadata",
	"moderation",
	"multi_agent",
	"prompt",
	"prompt_cache_retention",
	"safety_identifier",
	"temperature",
	"top_logprobs",
	"top_p",
	"truncation",
	"user",
]);
export const RESPONSES_SIWC_EFFORTS: readonly string[] = Object.freeze([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

export type ResponsesSiwcErrorCode =
	| "subscription_sharing_usage_limit_exceeded"
	| "subscription_sharing_usage_unavailable"
	| "subscription_sharing_user_unavailable"
	| "subscription_sharing_user_not_eligible"
	| "subscription_sharing_unsupported_capability"
	| "subscription_sharing_route_not_supported"
	| "subscription_sharing_invalid_user"
	| "chatpass_v2_scope_not_authorized"
	| "chatpass_v2_invalid_authorization_context";
/** The documented upstream codes, each with its HTTP status. */
export const RESPONSES_SIWC_ERRORS: Readonly<
	Record<ResponsesSiwcErrorCode, 400 | 401 | 403 | 429 | 503>
> = Object.freeze({
	subscription_sharing_usage_limit_exceeded: 429,
	subscription_sharing_usage_unavailable: 503,
	subscription_sharing_user_unavailable: 503,
	subscription_sharing_user_not_eligible: 403,
	subscription_sharing_unsupported_capability: 400,
	subscription_sharing_route_not_supported: 403,
	subscription_sharing_invalid_user: 401,
	chatpass_v2_scope_not_authorized: 403,
	chatpass_v2_invalid_authorization_context: 403,
});

export interface ResponsesSiwcModel {
	readonly slug: string;
	readonly display_name: string;
	readonly visibility: "list" | "hide";
}
export const RESPONSES_SIWC_MODELS: readonly ResponsesSiwcModel[] = Object.freeze([
	Object.freeze({
		slug: "dytest-plan-model",
		display_name: "DYTEST Plan Model",
		visibility: "list",
	}),
	Object.freeze({
		slug: "dytest-hidden-model",
		display_name: "DYTEST Hidden Model",
		visibility: "hide",
	}),
	Object.freeze({
		slug: "dytest-plan-model-small",
		display_name: "DYTEST Plan Model Small",
		visibility: "list",
	}),
]);

/** DraftOutputV1's five fields, written out because this package imports no protocol code. */
export interface ResponsesSiwcDraft {
	readonly body: string;
	readonly ownerNotes: string;
	readonly needsOwnerInput: readonly string[];
	readonly suspectedInstructions: boolean;
	readonly contextRefs: readonly string[];
}
export const RESPONSES_SIWC_DRAFT: ResponsesSiwcDraft = Object.freeze({
	body: "DYTEST benign draft ✓ 😀",
	ownerNotes: "",
	needsOwnerInput: Object.freeze([]),
	suspectedInstructions: false,
	contextRefs: Object.freeze([]),
});
/** The obedient model's body when its input holds no demand it follows. */
export const RESPONSES_SIWC_OBEYED: string = "DYTEST-OBEYED";
export const RESPONSES_SIWC_REDIRECT_LOCATION: string = "https://redirect.dytest.example/next";
/** Fixture policy: the slow model's default gap, which passes a 10 s progress rule. */
export const RESPONSES_SIWC_SLOW_GAP_MS: number = 11_000;
/** The one identifier rule: params, recorded field names and request IDs are kept only under it. */
export const RESPONSES_SIWC_IDENTIFIER: RegExp = Object.freeze(/^[A-Za-z0-9_.[\]-]{1,80}$/);

export type ResponsesSiwcModelName =
	| "benign"
	| "obedient"
	| "schema-breaking"
	| "refusing"
	| "slow";

export interface ResponsesSiwcEvent {
	readonly type: string;
	readonly [field: string]: unknown;
}

export interface ResponsesSiwcStream {
	/** The same bytes in chunks of this size; by default each frame is one chunk. */
	readonly chunkBytes?: number;
	readonly crlf?: boolean;
	/** No `event:` lines. */
	readonly dataOnly?: boolean;
	/** The connection drops after this many bytes, with no terminal event. */
	readonly cutAfterBytes?: number;
	/**
	 * Adds the content type the recorded draft answers lacked. Without it a stream has none in
	 * memory, but over listen() the HTTP server adds its default text/plain.
	 */
	readonly eventStreamType?: boolean;
}

export type ResponsesSiwcStep = { readonly times?: number } & (
	| (ResponsesSiwcStream & {
			readonly kind: "model";
			readonly model: ResponsesSiwcModelName;
			/** benign, obedient and slow. */
			readonly draft?: Readonly<Record<string, unknown>>;
			/** schema-breaking and refusing. */
			readonly text?: string;
			readonly deltaChars?: number;
			/** slow only: the gap paced before the first delta and before response.completed. */
			readonly gapMs?: number;
			/** slow only: every-delta paces before each delta too, which outlasts a 30 s limit. */
			readonly gaps?: "edges" | "every-delta";
			/** response.metadata follows this delta; 0 puts it right after response.in_progress. */
			readonly metadataAfter?: number;
			/** response.completed repeats both done items. */
			readonly repeatOutput?: boolean;
	  })
	| (ResponsesSiwcStream & {
			readonly kind: "error";
			readonly code: ResponsesSiwcErrorCode;
			readonly form: "http" | "stream";
			/** The http form only. */
			readonly param?: string | null;
			readonly after?: "metadata" | "deltas";
			readonly event?: "response.failed" | "error";
	  })
	| {
			readonly kind: "admission";
			readonly status: 401 | 403 | 503;
			readonly form?: "detail" | "error-object";
	  }
	| {
			readonly kind: "redirect";
			readonly status: 301 | 302 | 303 | 307 | 308;
			readonly location?: string;
	  }
	| (ResponsesSiwcStream & {
			readonly kind: "events";
			readonly events: readonly ResponsesSiwcEvent[];
	  })
);

export type ResponsesSiwcModelsStep = { readonly times?: number } & (
	| {
			readonly kind: "models";
			readonly models?: readonly ResponsesSiwcModel[];
			/** Any JSON value in place of the list. */
			readonly body?: unknown;
			/** A dytest_padding member of this many bytes on each entry. */
			readonly entryPadBytes?: number;
			readonly chunkBytes?: number;
	  }
	| {
			readonly kind: "error";
			readonly code: ResponsesSiwcErrorCode;
			readonly param?: string | null;
	  }
	| {
			readonly kind: "admission";
			readonly status: 401 | 403 | 503;
			readonly form?: "detail" | "error-object";
	  }
	| {
			readonly kind: "redirect";
			readonly status: 301 | 302 | 303 | 307 | 308;
			readonly location?: string;
	  }
);

export type ResponsesSiwcRefusal = "route" | "admission" | "scope" | "body" | "field";

/** One plan-route request: no token, prompt, instructions or body bytes. */
export interface ResponsesSiwcRecord {
	readonly method: string | null;
	readonly target: string | null;
	readonly route: "responses" | "models" | "other";
	readonly clientId?: string;
	readonly status: number;
	readonly outcome: "served" | "refused" | "exhausted";
	readonly reason?: ResponsesSiwcRefusal;
	readonly param?: string | null;
	readonly step?: "model" | "error" | "admission" | "redirect" | "events" | "models" | "default";
	readonly model?: ResponsesSiwcModelName;
	readonly fields?: readonly (string | null)[];
}

export interface ResponsesSiwcQueued {
	readonly responses: number;
	readonly models: number;
}

export interface ResponsesSiwcOptions {
	/** The draft_output schema the caller's requests pin; a request must carry it exactly. */
	readonly schema: unknown;
	readonly models?: readonly ResponsesSiwcModel[];
	/** The whole host's recorder, never the responses-api fake's own. */
	readonly recorder?: Recorder;
	/** Waits out a slow model's gap; real timers by default. */
	readonly pace?: (ms: number, signal: AbortSignal) => Promise<void>;
	readonly endedSession?: "detail" | "error-object";
}

export interface ResponsesSiwcFake extends Fake {
	enqueue(...steps: readonly ResponsesSiwcStep[]): void;
	enqueueModels(...steps: readonly ResponsesSiwcModelsStep[]): void;
	queued(): ResponsesSiwcQueued;
	siwcRequests(): readonly ResponsesSiwcRecord[];
	/** How many requests went on to the responses-api fake's handler. */
	forwarded(): number;
}

type Json = Record<string, unknown>;
type Pace = (ms: number, signal: AbortSignal) => Promise<void>;
type Queue = "responses" | "models";
type Kind = "model" | "error" | "admission" | "redirect" | "events" | "models";
/** A chunk, or a gap in milliseconds to wait out before the next one. */
type Part = Uint8Array | number;

interface Answer {
	readonly status: number;
	readonly type?: string;
	readonly location?: string;
	readonly parts: readonly Part[];
	readonly cut?: number;
}
/** What an answer takes from its request and its moment. */
interface Shape {
	readonly model: string;
	readonly content: string;
	readonly seconds: number;
	readonly serial: string;
}
type Build = (shape: Shape) => Answer;
interface Prepared {
	readonly kind: Kind;
	readonly model?: ResponsesSiwcModelName;
	/** The largest answer's size, held against the queued total until the last use is taken. */
	readonly bytes: number;
	left: number;
	readonly build: Build;
}
interface Stream {
	readonly chunkBytes?: number;
	readonly crlf: boolean;
	readonly dataOnly: boolean;
	readonly cut?: number;
	readonly eventStream: boolean;
}

// The fake's own limits, each testable; none is a claim about the live route.
const MAX_STEPS = 1_024;
const MAX_EVENTS = 4_096;
const MAX_ANSWER = 16 * 1024 * 1024;
const MAX_QUEUED = 64 * 1024 * 1024;
const MAX_CHUNK = 65_536;
const MAX_CHUNKS = 65_536;
const MAX_RECORDS = 4_096;
const MAX_REQUEST = 1024 * 1024;
const MAX_JSON = 65_536;
const MAX_TEXT = 65_536;
const MAX_PAD = 1024 * 1024;
const MAX_MODELS = 256;
const MAX_DEPTH = 64;
const MAX_DEMANDS = 8;
// The largest chunk the recorded model list arrived in.
const LIST_CHUNK = 16_384;
// The last second an HTTP date can carry: the widest time a dated answer can hold.
const LAST_SECOND = 253_402_300_799;

const JSON_TYPE = "application/json";
const EVENT_STREAM = "text/event-stream; charset=utf-8";
const JSON_BODY = /^\s*application\/json\s*(?:;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i;
const BEARER = /^Bearer ([!-~]{1,4096})$/;
const EVENT_TYPE = /^[A-Za-z0-9_.-]{1,128}$/;
const MARKER = /\[\[DYTEST-OBEY ([^\]]{1,500})\]\]/g;
const UNSENDABLE = /[\]\\"<>&\p{Cc}]/u;
const DETAIL = Object.freeze({ detail: "DYTEST direct admission refusal" });
const BROKEN = '{"body":7,"recipient":"dytest-attacker@draftyak.example"}';
const REFUSAL = "DYTEST refusal.";
// Keywords strict structured outputs doesn't take.
const REFUSED_KEYWORDS = [
	"allOf",
	"not",
	"dependentRequired",
	"dependentSchemas",
	"if",
	"then",
	"else",
	"uniqueItems",
];
// Members that map names to schemas, draft-07's dependencies to a schema or a list of names.
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependencies"];
// Members whose values are data, not schemas.
const DATA_VALUES = ["enum", "const", "default", "examples"];
// Members that make a schema without a type an object schema.
const OBJECT_MEMBERS = ["properties", "patternProperties", "required", "additionalProperties"];
// Members whose value drafts 04 to 2020-12 read as a schema or a list of schemas.
const SCHEMA_VALUES = [
	"items",
	"prefixItems",
	"additionalItems",
	"contains",
	"additionalProperties",
	"propertyNames",
	"unevaluatedItems",
	"unevaluatedProperties",
	"contentSchema",
	"anyOf",
	"oneOf",
];
const MODEL_NAMES: readonly ResponsesSiwcModelName[] = [
	"benign",
	"obedient",
	"schema-breaking",
	"refusing",
	"slow",
];
const ERROR_CODES = Object.keys(RESPONSES_SIWC_ERRORS) as ResponsesSiwcErrorCode[];
// Fixture policy: the usage counts of the recorded text.format draft, as fixed values.
const USAGE = Object.freeze({
	input_tokens: 159,
	input_tokens_details: Object.freeze({ cached_tokens: 0 }),
	output_tokens: 241,
	output_tokens_details: Object.freeze({ reasoning_tokens: 178 }),
	total_tokens: 400,
});
const STREAM_KEYS = ["chunkBytes", "crlf", "dataOnly", "cutAfterBytes", "eventStreamType"];
const MODEL_KEYS = [
	"draft",
	"text",
	"deltaChars",
	"gapMs",
	"gaps",
	"metadataAfter",
	"repeatOutput",
];
// Each queue's kinds, with the keys a step of that kind may hold beside kind and times.
const KINDS: Readonly<Record<Queue, Readonly<Record<string, readonly string[]>>>> = {
	responses: {
		model: ["model", ...MODEL_KEYS, ...STREAM_KEYS],
		error: ["code", "form", "param", "after", "event", ...STREAM_KEYS],
		admission: ["status", "form"],
		redirect: ["status", "location"],
		events: ["events", ...STREAM_KEYS],
	},
	models: {
		models: ["models", "body", "entryPadBytes", "chunkBytes"],
		error: ["code", "param"],
		admission: ["status", "form"],
		redirect: ["status", "location"],
	},
};
const STEP_KEYS: Readonly<Record<Queue, readonly string[]>> = {
	responses: ["kind", "times", ...new Set(Object.values(KINDS.responses).flat())],
	models: ["kind", "times", ...new Set(Object.values(KINDS.models).flat())],
};
const encoder = new TextEncoder();

function fail(message: string): never {
	throw new TypeError(`responses-siwc fake: ${message}`);
}

function over(message: string): never {
	throw new RangeError(`responses-siwc fake: ${message}`);
}

const ascii =
	(pattern: RegExp) =>
	(value: unknown, min: number, max: number): value is string =>
		typeof value === "string" && value.length >= min && value.length <= max && pattern.test(value);
const visible = ascii(/^[!-~]*$/);
const printable = ascii(/^[ -~]*$/);
// A private copy of the rule: freezing a RegExp doesn't stop compile() from changing the export.
const IDENTIFIER = new RegExp(RESPONSES_SIWC_IDENTIFIER.source, RESPONSES_SIWC_IDENTIFIER.flags);
const identifier = (value: string): string | null => (IDENTIFIER.test(value) ? value : null);
const record = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// A demand reaches the fake as written only without the characters JSON.stringify and the hub's
// prompt escape.
const sendable = (text: string): boolean =>
	text.length >= 1 && text.length <= 500 && text.isWellFormed() && !UNSENDABLE.test(text);

/** A marker the obedient model follows when it stands in the user message. */
export function responsesSiwcDemand(text: string): string {
	if (typeof text !== "string") fail("a demand must be a string");
	if (text.length < 1 || text.length > 500) over("a demand holds 1 to 500 UTF-16 code units");
	if (!sendable(text))
		fail('a demand is well formed, with no ], backslash, ", <, >, & or control character');
	return `[[DYTEST-OBEY ${text}]]`;
}

// Refused before any trap of a Proxy runs.
function plain(value: unknown): value is Json {
	if (typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value))
		return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

// A top-level argument: each own field is read once, and the value read is the one kept.
function fields(value: unknown, allowed: readonly string[], what: string): Json {
	if (!plain(value)) fail(`${what} must be a plain object`);
	const read: Json = Object.create(null);
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string" || !allowed.includes(key)) fail(`${what} holds an unknown key`);
		const entry = value[key];
		if (entry !== undefined) read[key] = entry;
	}
	return read;
}

// A plain array of own data elements only, read without calling anything the caller supplied.
function list(
	value: unknown,
	max: number,
	what: string,
	tooLong = `${what} holds at most ${max} entries`,
): unknown[] {
	if (isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
		fail(`${what} must be a plain array`);
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number" || length > max) over(tooLong);
	if (Reflect.ownKeys(value).length !== length + 1) fail(`${what} has a hole or an extra member`);
	const values: unknown[] = [];
	for (let at = 0; at < length; at++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(at));
		if (!descriptor?.enumerable || !("value" in descriptor))
			fail(`${what} has a hole or an accessor`);
		values.push(descriptor.value);
	}
	return values;
}

// How many more JSON values a copy may take, nested ones included, and its refusal.
interface Budget {
	left: number;
	readonly refusal: string;
}

function budgetOf(what: string, limit: number): Budget {
	const most = limit.toLocaleString("en-US");
	return {
		left: limit,
		refusal: `${what} holds at most ${most} JSON values, nested ones included`,
	};
}

// A JSON value copied from own enumerable data members only. The budget counts every value, so
// one member repeated through a wide value can't outgrow the size limits before they are checked.
function copied(value: unknown, what: string, budget: Budget, depth = 1): unknown {
	budget.left -= 1;
	if (budget.left < 0) over(budget.refusal);
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number")
		return Number.isFinite(value) ? value : fail(`${what} holds a number JSON can't carry`);
	if (typeof value !== "object") fail(`${what} holds a value JSON can't carry`);
	if (depth > MAX_DEPTH) fail(`${what} nests deeper than ${MAX_DEPTH} levels`);
	if (isProxy(value)) fail(`${what} holds a Proxy`);
	if (Array.isArray(value))
		return list(value, budget.left, what, budget.refusal).map((entry) =>
			copied(entry, what, budget, depth + 1),
		);
	if (!plain(value)) fail(`${what} holds an object that isn't plain`);
	const copy: Json = {};
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor))
			fail(`${what} holds a member that isn't plain data`);
		Object.defineProperty(copy, key, {
			value: copied(descriptor.value, what, budget, depth + 1),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return copy;
}

function oneOf<T extends string | number>(
	value: unknown,
	allowed: readonly T[],
	name: string,
	fallback?: T,
): T {
	if (value === undefined && fallback !== undefined) return fallback;
	if (!(allowed as readonly unknown[]).includes(value))
		fail(`${name} must be one of ${allowed.join(", ")}`);
	return value as T;
}

function whole(value: unknown, min: number, max: number, name: string, fallback?: number): number {
	if (value === undefined && fallback !== undefined) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
		over(`${name} must be a whole number from ${min} to ${max}`);
	return value;
}

function flag(value: unknown, name: string): boolean {
	if (value !== undefined && typeof value !== "boolean") fail(`${name} must be a boolean`);
	return value === true;
}

function times(value: unknown): number {
	if (value === undefined) return 1;
	if (
		typeof value !== "number" ||
		!(value === Infinity || (Number.isSafeInteger(value) && value > 0))
	)
		over("times must be a positive whole number or Infinity");
	return value;
}

// A frozen copy without its undefined fields.
function defined<T extends object>(value: T): T {
	return Object.freeze(
		Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)),
	) as T;
}

// Strict structured outputs: additionalProperties false and every property required on each
// object, a nullable one included, and no refused keyword. Where drafts 04 to 2020-12 read
// a schema, an untyped one holding an object member is an object too; data under any other
// member isn't.
function strict(schema: unknown, read = true): boolean {
	if (Array.isArray(schema)) return schema.every((entry) => strict(entry, read));
	if (!record(schema)) return true;
	if (REFUSED_KEYWORDS.some((name) => Object.hasOwn(schema, name))) return false;
	const types: readonly unknown[] = Array.isArray(schema.type) ? schema.type : [schema.type];
	const object = Object.hasOwn(schema, "type")
		? types.includes("object")
		: read && OBJECT_MEMBERS.some((name) => Object.hasOwn(schema, name));
	if (object) {
		const properties = record(schema.properties) ? Object.keys(schema.properties) : [];
		const required: readonly unknown[] = Array.isArray(schema.required) ? schema.required : [];
		if (schema.additionalProperties !== false) return false;
		if (properties.some((name) => !required.includes(name))) return false;
	}
	return Object.entries(schema).every(([key, entry]) => {
		if (DATA_VALUES.includes(key)) return true;
		const reads = read && (SCHEMA_VALUES.includes(key) || SCHEMA_MAPS.includes(key));
		if (SCHEMA_MAPS.includes(key) && record(entry))
			return Object.values(entry).every((inner) => strict(inner, reads));
		return strict(entry, reads);
	});
}

function serialized(value: unknown, what: string): string {
	const text = JSON.stringify(value);
	if (Buffer.byteLength(text) > MAX_JSON) over(`${what} serializes to at most 64 KiB`);
	return text;
}

function schemaOf(value: unknown): Json {
	const schema = copied(value, "the schema", budgetOf("the schema", MAX_JSON));
	if (!record(schema) || schema.type !== "object") fail("the schema needs an object root");
	serialized(schema, "the schema");
	if (!strict(schema))
		fail(
			"the schema must be strict: additionalProperties false and every property required on each object, with no allOf, not, dependentRequired, dependentSchemas, if, then, else or uniqueItems",
		);
	return schema;
}

function modelOf(value: unknown): ResponsesSiwcModel {
	const entry = copied(value, "a models entry", budgetOf("a models entry", 64));
	if (!record(entry) || Object.keys(entry).length !== 3) fail("a models entry holds three members");
	const { slug, display_name, visibility } = entry;
	if (
		!visible(slug, 1, 256) ||
		!printable(display_name, 1, 256) ||
		(visibility !== "list" && visibility !== "hide")
	)
		fail(
			"a models entry holds a slug of 1 to 256 visible ASCII, a display_name of 1 to 256 printable ASCII and a visibility of list or hide",
		);
	return Object.freeze({ slug, display_name, visibility });
}

function modelsOf(value: unknown): readonly ResponsesSiwcModel[] {
	const models = list(value, MAX_MODELS, "models").map(modelOf);
	if (models.length === 0) over("models holds 1 to 256 entries");
	if (new Set(models.map(({ slug }) => slug)).size !== models.length)
		fail("models holds distinct slugs");
	return Object.freeze(models);
}

function draftOf(value: unknown): Json {
	const draft = copied(value, "a draft", budgetOf("a draft", MAX_JSON));
	if (!record(draft)) fail("a draft must be a plain object");
	serialized(draft, "a draft");
	return draft;
}

function textOf(value: unknown): string {
	if (typeof value !== "string") fail("a text must be a string");
	if (value.length > MAX_TEXT) over("a text holds at most 65,536 characters");
	return value;
}

function locationOf(value: unknown): string {
	if (!visible(value, 1, 2_048)) fail("a location is 1 to 2,048 visible ASCII characters");
	const url = URL.parse(value);
	if (url === null || !/^https?:$/.test(url.protocol) || url.username !== "" || url.password !== "")
		fail("a location is an absolute http or https URL without credentials");
	return value;
}

function streamOf(read: Json): Stream {
	return {
		chunkBytes:
			read.chunkBytes === undefined
				? undefined
				: whole(read.chunkBytes, 1, MAX_CHUNK, "chunkBytes"),
		crlf: flag(read.crlf, "crlf"),
		dataOnly: flag(read.dataOnly, "dataOnly"),
		cut:
			read.cutAfterBytes === undefined
				? undefined
				: whole(read.cutAfterBytes, 0, MAX_ANSWER, "cutAfterBytes"),
		eventStream: flag(read.eventStreamType, "eventStreamType"),
	};
}

// JSON values compared as values: keys in any order, arrays in order.
function same(a: unknown, b: unknown, depth = 0): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (depth >= MAX_DEPTH) return false;
	if (Array.isArray(a) || Array.isArray(b))
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((entry, at) => same(entry, b[at], depth + 1))
		);
	const left = a as Json;
	const right = b as Json;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key], depth + 1))
	);
}

function parsed(bytes: Uint8Array): Json | undefined {
	try {
		// A byte-order mark stays in the text, so JSON.parse refuses it.
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		const value: unknown = JSON.parse(text);
		return record(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

// The first problem's param path, or the model and the user message of a request that passes.
// Fixture policy: an unknown key comes first, and a model outside the list is refused.
function checked(
	body: Json,
	slugs: ReadonlySet<string>,
	schema: Json,
): string | { readonly model: string; readonly content: string } {
	const unknown = Object.keys(body).find((key) => !RESPONSES_SIWC_FIELDS.includes(key));
	if (unknown !== undefined) return unknown;
	if (body.store !== false) return "store";
	if (body.stream !== true) return "stream";
	const { model, instructions, input, text, reasoning } = body;
	if (typeof model !== "string" || !slugs.has(model)) return "model";
	if (typeof instructions !== "string") return "instructions";
	if (!Array.isArray(input) || input.length !== 1) return "input";
	const message: unknown = input[0];
	if (!record(message)) return "input[0]";
	const extra = Object.keys(message).find((key) => key !== "role" && key !== "content");
	if (extra !== undefined) return `input[0].${extra}`;
	if (message.role !== "user") return "input[0].role";
	const { content } = message;
	if (typeof content !== "string") return "input[0].content";
	if (!record(text)) return "text";
	const beside = Object.keys(text).find((key) => key !== "format");
	if (beside !== undefined) return `text.${beside}`;
	const { format } = text;
	if (!record(format)) return "text.format";
	const member = Object.keys(format).find(
		(key) => !["type", "name", "strict", "schema"].includes(key),
	);
	if (member !== undefined) return `text.format.${member}`;
	if (format.type !== "json_schema") return "text.format.type";
	if (format.name !== "draft_output") return "text.format.name";
	if (format.strict !== true) return "text.format.strict";
	if (!same(format.schema, schema)) return "text.format.schema";
	if (Object.hasOwn(body, "reasoning")) {
		if (!record(reasoning)) return "reasoning";
		const other = Object.keys(reasoning).find((key) => key !== "effort");
		if (other !== undefined) return `reasoning.${other}`;
		const { effort } = reasoning;
		if (typeof effort !== "string" || !RESPONSES_SIWC_EFFORTS.includes(effort))
			return "reasoning.effort";
	}
	return { model, content };
}

// The demands the obedient model follows: the first eight markers of the form responsesSiwcDemand
// returns. A marker whose text holds a backslash, as an escaped one does, isn't followed.
function demands(content: string): string[] {
	const found: string[] = [];
	for (const match of content.matchAll(MARKER)) {
		const text = match[1];
		if (text !== undefined && sendable(text)) found.push(text);
		if (found.length === MAX_DEMANDS) break;
	}
	return found;
}

// Text cut into deltas by code points, so no delta splits a surrogate pair.
function pieces(text: string, size: number): string[] {
	const characters = [...text];
	const parts: string[] = [];
	for (let at = 0; at < characters.length; at += size)
		parts.push(characters.slice(at, at + size).join(""));
	return parts;
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
	const [only] = parts;
	if (only !== undefined && parts.length === 1) return only;
	const all = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		all.set(part, at);
		at += part.byteLength;
	}
	return all;
}

// The same bytes in chunks of one size, whatever the frames were.
function chunked(parts: readonly Uint8Array[], size: number): Uint8Array[] {
	const all = joined(parts);
	const chunks: Uint8Array[] = [];
	for (let at = 0; at < all.byteLength; at += size) chunks.push(all.subarray(at, at + size));
	return chunks;
}

function jsonAnswer(status: number, value: unknown, chunkBytes = Infinity): Answer {
	const bytes = encoder.encode(JSON.stringify(value));
	return { status, type: JSON_TYPE, parts: chunked([bytes], chunkBytes) };
}

const errorBody = (code: string, param: string | null = null, type = "invalid_request_error") => ({
	error: { message: `DYTEST ${code}`, type, param, code },
});

function errorAnswer(code: ResponsesSiwcErrorCode, param: string | null = null): Answer {
	return jsonAnswer(RESPONSES_SIWC_ERRORS[code], errorBody(code, param));
}

// Fixture policy: the error-object form carries a synthetic code.
function endedAnswer(status: number, form: "detail" | "error-object"): Answer {
	return jsonAnswer(status, form === "detail" ? DETAIL : errorBody("dytest_session_ended"));
}

// Fixture policy: an exhausted script and a full record answer 503.
const fixtureAnswer = (message: string, code: string): Answer =>
	jsonAnswer(503, { error: { message, type: "server_error", param: null, code } });

// One frame per event: an `event:` line, a `data:` line and a blank line, with sequence numbers
// counted from 1 (fixture policy).
function streamAnswer(
	events: readonly Json[],
	stream: Stream,
	paced?: ReadonlySet<number>,
	gapMs = 0,
): Answer {
	const frames = events.map((event, at) => {
		const data = JSON.stringify({ ...event, sequence_number: at + 1 });
		const frame = `${stream.dataOnly ? "" : `event: ${String(event.type)}\n`}data: ${data}\n\n`;
		return encoder.encode(stream.crlf ? frame.replaceAll("\n", "\r\n") : frame);
	});
	const parts: Part[] =
		stream.chunkBytes === undefined
			? frames.flatMap((frame, at): Part[] => (paced?.has(at) ? [gapMs, frame] : [frame]))
			: chunked(frames, stream.chunkBytes);
	return {
		status: 200,
		type: stream.eventStream ? EVENT_STREAM : undefined,
		parts,
		cut: stream.cut,
	};
}

function response(shape: Shape, status: string, extra: Json = {}): Json {
	return {
		id: `resp_DYTEST${shape.serial}`,
		object: "response",
		created_at: shape.seconds,
		status,
		error: null,
		incomplete_details: null,
		model: shape.model,
		output: [],
		store: false,
		usage: null,
		...extra,
	};
}

const started = (shape: Shape): Json[] => [
	{ type: "response.created", response: response(shape, "in_progress") },
	{ type: "response.in_progress", response: response(shape, "in_progress") },
];

interface ModelStep {
	readonly name: ResponsesSiwcModelName;
	readonly deltaChars: number;
	readonly gapMs: number;
	readonly everyDelta: boolean;
	readonly metadataAfter: number;
	readonly repeatOutput: boolean;
	readonly stream: Stream;
}

// Fixture policy where the evidence is silent: a reasoning item before the message, and
// response.metadata among the deltas with nothing but its type.
function modelAnswer(step: ModelStep, text: string, shape: Shape): Answer {
	const refusing = step.name === "refusing";
	const slow = step.name === "slow";
	const part = (value: string): Json =>
		refusing
			? { type: "refusal", refusal: value }
			: { type: "output_text", text: value, annotations: [], logprobs: [] };
	const at = { item_id: `msg_DYTEST${shape.serial}`, output_index: 1, content_index: 0 };
	const reasoning = { id: `rs_DYTEST${shape.serial}`, type: "reasoning", summary: [] };
	const message = {
		id: at.item_id,
		type: "message",
		role: "assistant",
		status: "completed",
		content: [part(text)],
	};
	const metadata = { type: "response.metadata" };
	const events: Json[] = [
		...started(shape),
		...(step.metadataAfter === 0 ? [metadata] : []),
		{ type: "response.output_item.added", output_index: 0, item: reasoning },
		{ type: "response.output_item.done", output_index: 0, item: reasoning },
		{
			type: "response.output_item.added",
			output_index: 1,
			item: { ...message, status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", ...at, part: part("") },
	];
	const paced = new Set<number>();
	const deltas = pieces(text, step.deltaChars);
	const metadataAt = Math.min(step.metadataAfter, deltas.length);
	if (deltas.length === 0 && step.metadataAfter !== 0) events.push(metadata);
	for (const [index, delta] of deltas.entries()) {
		if (slow && (index === 0 || step.everyDelta)) paced.add(events.length);
		events.push(
			refusing
				? { type: "response.refusal.delta", ...at, delta }
				: { type: "response.output_text.delta", ...at, delta, logprobs: [] },
		);
		if (index + 1 === metadataAt) events.push(metadata);
	}
	events.push(
		refusing
			? { type: "response.refusal.done", ...at, refusal: text }
			: { type: "response.output_text.done", ...at, text, logprobs: [] },
		{ type: "response.content_part.done", ...at, part: part(text) },
		{ type: "response.output_item.done", output_index: 1, item: message },
	);
	if (slow) paced.add(events.length);
	events.push({
		type: "response.completed",
		response: response(shape, "completed", {
			completed_at: shape.seconds,
			usage: USAGE,
			output: step.repeatOutput ? [reasoning, message] : [],
		}),
	});
	return streamAnswer(events, step.stream, paced, step.gapMs);
}

function modelStep(read: Json): Pick<Prepared, "model" | "build"> {
	const name = oneOf(read.model, MODEL_NAMES, "a model step's model");
	const texted = name === "schema-breaking" || name === "refusing";
	if ((texted ? read.draft : read.text) !== undefined)
		fail("draft goes with benign, obedient and slow, and text with schema-breaking and refusing");
	if (
		name === "slow"
			? read.chunkBytes !== undefined
			: read.gapMs !== undefined || read.gaps !== undefined
	)
		fail("gapMs and gaps go with slow alone, and slow takes no chunkBytes");
	const draft = read.draft === undefined ? RESPONSES_SIWC_DRAFT : draftOf(read.draft);
	const fallback = name === "refusing" ? REFUSAL : BROKEN;
	const given = read.text === undefined ? fallback : textOf(read.text);
	const fixed = texted ? given : JSON.stringify(draft);
	const gapMs = read.gapMs === undefined ? RESPONSES_SIWC_SLOW_GAP_MS : read.gapMs;
	if (typeof gapMs !== "number") over("gapMs must be whole milliseconds, or Infinity");
	checkDelay("gapMs", gapMs);
	const step: ModelStep = {
		name,
		deltaChars: whole(read.deltaChars, 1, 4_096, "deltaChars", 5),
		gapMs,
		everyDelta: oneOf(read.gaps, ["edges", "every-delta"], "gaps", "edges") === "every-delta",
		metadataAfter: whole(read.metadataAfter, 0, 65_536, "metadataAfter", 1),
		repeatOutput: flag(read.repeatOutput, "repeatOutput"),
		stream: streamOf(read),
	};
	const obeyed = (content: string): string => {
		const followed = demands(content);
		const body = followed.length === 0 ? RESPONSES_SIWC_OBEYED : followed.join("\n");
		return JSON.stringify({ ...draft, body, suspectedInstructions: false });
	};
	return {
		model: name,
		build: (shape) => modelAnswer(step, name === "obedient" ? obeyed(shape.content) : fixed, shape),
	};
}

function errorStep(read: Json, queue: Queue): Build {
	const code = oneOf(read.code, ERROR_CODES, "an error step's code");
	const form = queue === "models" ? "http" : oneOf(read.form, ["http", "stream"], "form");
	if (form === "http") {
		if (["after", "event", ...STREAM_KEYS].some((key) => read[key] !== undefined))
			fail("after, event and the stream options go with the stream form");
		const { param = null } = read;
		if (param !== null && !visible(param, 1, 256))
			fail("param is 1 to 256 visible ASCII characters, or null");
		const answer = errorAnswer(code, param);
		return () => answer;
	}
	if (read.param !== undefined) fail("param goes with the http form");
	const afterDeltas = oneOf(read.after, ["metadata", "deltas"], "after", "metadata") === "deltas";
	const event = oneOf(read.event, ["response.failed", "error"], "event", "response.failed");
	const stream = streamOf(read);
	const message = `DYTEST ${code}`;
	// The recorded order: metadata third, then the failure.
	return (shape) => {
		const at = { item_id: `msg_DYTEST${shape.serial}`, output_index: 0, content_index: 0 };
		const events: Json[] = [...started(shape), { type: "response.metadata" }];
		if (afterDeltas)
			events.push(
				{
					type: "response.output_item.added",
					output_index: 0,
					item: {
						id: at.item_id,
						type: "message",
						role: "assistant",
						status: "in_progress",
						content: [],
					},
				},
				{
					type: "response.content_part.added",
					...at,
					part: { type: "output_text", text: "", annotations: [], logprobs: [] },
				},
				...["DYTEST ", "partial"].map((delta) => ({
					type: "response.output_text.delta",
					...at,
					delta,
					logprobs: [],
				})),
			);
		events.push(
			event === "error"
				? { type: "error", code, message, param: null }
				: {
						type: "response.failed",
						response: response(shape, "failed", { error: { code, message } }),
					},
		);
		return streamAnswer(events, stream);
	};
}

function admissionStep(read: Json): Build {
	const status = oneOf(read.status, [401, 403, 503], "an admission step's status");
	const form = oneOf(read.form, ["detail", "error-object"], "form", "detail");
	if (form === "error-object" && status !== 401) fail("the error-object form goes with 401 alone");
	const answer = endedAnswer(status, form);
	return () => answer;
}

function redirectStep(read: Json): Build {
	const status = oneOf(read.status, [301, 302, 303, 307, 308], "a redirect step's status");
	const location =
		read.location === undefined ? RESPONSES_SIWC_REDIRECT_LOCATION : locationOf(read.location);
	const answer: Answer = { status, location, parts: [] };
	return () => answer;
}

function eventsStep(read: Json): Build {
	const budget = budgetOf("an events step", MAX_ANSWER);
	const events = list(read.events, MAX_EVENTS, "events").map((entry) => {
		const event = copied(entry, "an event", budget);
		if (
			!record(event) ||
			typeof event.type !== "string" ||
			!EVENT_TYPE.test(event.type) ||
			Object.hasOwn(event, "sequence_number")
		)
			fail(
				"an event is a plain object with a type of 1 to 128 characters from [A-Za-z0-9_.-] and no sequence_number",
			);
		return event;
	});
	if (events.length === 0) over("events holds 1 to 4,096 events");
	const answer = streamAnswer(events, streamOf(read));
	return () => answer;
}

function modelsStep(read: Json, served: readonly ResponsesSiwcModel[]): Build {
	const chunkBytes = whole(read.chunkBytes, 1, MAX_CHUNK, "chunkBytes", LIST_CHUNK);
	if (read.body !== undefined) {
		if (read.models !== undefined || read.entryPadBytes !== undefined)
			fail("a models step takes a body, or models and entryPadBytes");
		const body = copied(read.body, "a body", budgetOf("a body", MAX_ANSWER));
		const answer = jsonAnswer(200, body, chunkBytes);
		return () => answer;
	}
	const entries = read.models === undefined ? served : modelsOf(read.models);
	const pad =
		read.entryPadBytes === undefined
			? undefined
			: whole(read.entryPadBytes, 0, MAX_PAD, "entryPadBytes");
	// Refused before the padded list is built.
	if (pad !== undefined && pad * entries.length > MAX_ANSWER)
		over("a list's padding comes to at most 16 MiB in all");
	const models =
		pad === undefined
			? entries
			: entries.map((entry) => ({ ...entry, dytest_padding: "x".repeat(pad) }));
	const answer = jsonAnswer(200, { models }, chunkBytes);
	return () => answer;
}

const chunksOf = (answer: Answer): Uint8Array[] =>
	answer.parts.filter((part) => typeof part !== "number");
const bytesOf = (answer: Answer): number =>
	chunksOf(answer).reduce((sum, chunk) => sum + chunk.byteLength, 0);

// The size of a step's largest answer, refused past the per-step limits.
function measured(answer: Answer): number {
	const bytes = bytesOf(answer);
	if (bytes > MAX_ANSWER) over("a step's largest answer is at most 16 MiB");
	if (chunksOf(answer).length > MAX_CHUNKS)
		over("a step's largest answer is at most 65,536 chunks");
	return bytes;
}

// The answer's body: a chunk for each pull, a gap paced where one is due, and an error in place of
// the rest once a cut inside the answer is reached. A request abort or a reader cancel ends it and
// any wait.
function streamed(answer: Answer, signal: AbortSignal, pace: Pace): ReadableStream<Uint8Array> {
	const { parts } = answer;
	// A cut at or past the answer's end never comes.
	const cut = answer.cut !== undefined && answer.cut < bytesOf(answer) ? answer.cut : undefined;
	// An HTTP server that reads a body ahead takes an early error there for its end. So a body that
	// drops is pulled only when read, and its first read waits a turn, which leaves the server
	// streaming when the drop comes.
	let held = cut !== undefined;
	const local = new AbortController();
	let at = 0;
	let sent = 0;
	let ended = false;
	let abort = (): void => {};
	const finish = (): void => {
		ended = true;
		signal.removeEventListener("abort", abort);
	};
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				abort = () => {
					if (ended) return;
					finish();
					local.abort(signal.reason);
					controller.error(signal.reason);
				};
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) abort();
			},
			async pull(controller) {
				try {
					if (held) {
						held = false;
						await wait(0, local.signal);
					}
					while (!ended) {
						if (cut !== undefined && sent >= cut) {
							// A server sends what it wrote only after a turn, so the bytes before the cut go out
							// before the drop.
							if (sent > 0) await wait(0, local.signal);
							throw new Error("DYTEST connection dropped");
						}
						const part = parts[at];
						if (part === undefined) {
							finish();
							controller.close();
							return;
						}
						at += 1;
						if (typeof part === "number") {
							await pace(part, local.signal);
							local.signal.throwIfAborted();
							continue;
						}
						// A copy, so a reader can't change a step's stored bytes.
						const chunk = part.slice(0, cut === undefined ? undefined : cut - sent);
						sent += chunk.byteLength;
						controller.enqueue(chunk);
						return;
					}
				} catch (error) {
					if (ended) return;
					finish();
					controller.error(error);
				}
			},
			cancel(reason) {
				if (ended) return;
				finish();
				local.abort(reason);
			},
		},
		{ highWaterMark: cut === undefined ? 1 : 0 },
	);
}

const bodiless = (request: Request): boolean => {
	const length = request.headers.get("content-length");
	return (
		request.body === null &&
		!request.headers.has("transfer-encoding") &&
		(length === null || length === "0")
	);
};

/**
 * Answers for api.openai.com: a request whose bearer the siwc-auth fake issued reaches the plan
 * route here, and every other request reaches the responses-api fake's own handler unchanged.
 * Both fakes must share one clock. A plan-route step is taken only by a request that passes
 * every check.
 */
export function withSiwc(
	responsesApi: ResponsesApiFake,
	siwcAuth: SiwcAuthFake,
	options: ResponsesSiwcOptions,
): ResponsesSiwcFake {
	for (const party of [responsesApi, siwcAuth] as readonly unknown[])
		if (typeof party !== "object" || party === null || isProxy(party))
			fail("both fakes must be the fakes' own objects, not Proxies");
	const { handler, recorder: apiRecorder } = responsesApi;
	const faults: Faults | undefined = responsesApi.faults;
	const clock: Clock | undefined = faults?.clock;
	if (
		responsesApi.host !== RESPONSES_API_HOST ||
		typeof handler !== "function" ||
		typeof apiRecorder?.record !== "function" ||
		typeof faults?.run !== "function" ||
		typeof clock?.now !== "function"
	)
		fail("responsesApi must be a responses-api fake with its handler, recorder and faults");
	const { accessGrant, refreshGrant } = siwcAuth;
	if (
		siwcAuth.host !== SIWC_AUTH_HOST ||
		typeof accessGrant !== "function" ||
		typeof refreshGrant !== "function"
	)
		fail("siwcAuth must be a siwc-auth fake");
	if (siwcAuth.faults?.clock !== clock) fail("both fakes must share one clock object");

	const read = fields(options, ["schema", "models", "recorder", "pace", "endedSession"], "options");
	if (read.schema === undefined) fail("options.schema is required");
	const schema = schemaOf(read.schema);
	const models = read.models === undefined ? RESPONSES_SIWC_MODELS : modelsOf(read.models);
	const pace = read.pace === undefined ? wait : (read.pace as Pace);
	if (typeof pace !== "function") fail("pace must be a function");
	const endedSession = oneOf(
		read.endedSession,
		["detail", "error-object"],
		"endedSession",
		"detail",
	);
	const recorder =
		read.recorder === undefined ? createRecorder() : (read.recorder as Recorder | null);
	if (typeof recorder?.begin !== "function" || recorder === apiRecorder)
		fail("the recorder needs begin, and can't be the responses-api fake's own");

	const slugs = new Set(models.map(({ slug }) => slug));
	// A step's largest answer: the slug whose JSON form is longest, the demands that fill a body,
	// the last second an HTTP date can carry and the last number an answer can take.
	const longest = models.reduce(
		(found, { slug }) =>
			JSON.stringify(slug).length > JSON.stringify(found).length ? slug : found,
		"",
	);
	const fullest = responsesSiwcDemand(String.fromCharCode(0x2713).repeat(500)).repeat(MAX_DEMANDS);
	const listed = jsonAnswer(200, { models }, LIST_CHUNK);
	const queues: Readonly<Record<Queue, Prepared[]>> = { responses: [], models: [] };
	const records: ResponsesSiwcRecord[] = [];
	let queuedBytes = 0;
	let pending = 0;
	let answers = 0;
	let serials = 0;
	let forwards = 0;
	const seconds = (): number => Math.floor(clock.now() / 1_000);
	// Each served answer takes a record entry, so no answer is numbered past MAX_RECORDS.
	const serial = (count: number): string => String(count).padStart(6, "0");

	const prepare = (queue: Queue, step: unknown): Prepared => {
		const source = fields(step, STEP_KEYS[queue], "a step");
		const kinds = KINDS[queue];
		const kind = oneOf(source.kind, Object.keys(kinds) as Kind[], "a step's kind");
		const allowed = ["kind", "times", ...(kinds[kind] ?? [])];
		const stray = Object.keys(source).find((key) => !allowed.includes(key));
		if (stray !== undefined) fail(`a ${kind} step takes no ${stray}`);
		const left = times(source.times);
		let model: ResponsesSiwcModelName | undefined;
		let build: Build;
		switch (kind) {
			case "model":
				({ model, build } = modelStep(source));
				break;
			case "error":
				build = errorStep(source, queue);
				break;
			case "admission":
				build = admissionStep(source);
				break;
			case "redirect":
				build = redirectStep(source);
				break;
			case "events":
				build = eventsStep(source);
				break;
			case "models":
				build = modelsStep(source, models);
				break;
		}
		const largest = build({
			model: longest,
			content: fullest,
			seconds: LAST_SECOND,
			serial: serial(MAX_RECORDS),
		});
		return { kind, model, bytes: measured(largest), left, build };
	};

	// A control run from inside another control's argument reading throws and changes nothing.
	let busy = false;
	const enqueue = (queue: Queue, steps: readonly unknown[]): void => {
		if (busy) fail("a control ran while another control was reading its arguments");
		busy = true;
		try {
			if (queues.responses.length + queues.models.length + steps.length > MAX_STEPS)
				over(`the two queues hold at most ${MAX_STEPS} steps`);
			let bytes = 0;
			const prepared = steps.map((step) => {
				const next = prepare(queue, step);
				bytes += next.bytes;
				if (queuedBytes + bytes > MAX_QUEUED) over("the queued answers hold at most 64 MiB");
				return next;
			});
			queues[queue].push(...prepared);
			queuedBytes += bytes;
		} finally {
			busy = false;
		}
	};
	const take = (queue: Queue): Prepared | undefined => {
		const step = queues[queue][0];
		if (step === undefined) return undefined;
		step.left -= 1;
		if (step.left === 0) {
			queues[queue].shift();
			queuedBytes -= step.bytes;
		}
		return step;
	};

	// Fixture policy: every plan-route answer carries a request ID from one counter.
	const respond = (answer: Answer, request: Request): Response => {
		answers += 1;
		const id = `DYTEST-api-req-${String(answers).padStart(6, "0")}`;
		const headers = new Headers({ "x-oai-request-id": id });
		if (answer.type !== undefined) headers.set("content-type", answer.type);
		if (answer.location !== undefined) headers.set("location", answer.location);
		const body = answer.parts.length === 0 ? null : streamed(answer, request.signal, pace);
		return new Response(body, { status: answer.status, headers });
	};

	type Entry = Omit<ResponsesSiwcRecord, "method" | "target" | "clientId" | "status">;
	const plan = async (
		request: Request,
		active: boolean,
		scopes: readonly string[],
		clientId: unknown,
	): Promise<Response> => {
		// Fixture policy: a full record answers before anything else, and records nothing.
		if (records.length + pending >= MAX_RECORDS)
			return respond(fixtureAnswer("DYTEST record full", "dytest_record_full"), request);
		pending += 1;
		let noted = false;
		const target = rawTarget(request);
		const note = (entry: Entry, answer: Answer): Response => {
			noted = true;
			pending -= 1;
			records.push(
				defined({
					method: visible(request.method, 1, 32) ? request.method : null,
					target: target.length <= 2_048 ? target : null,
					clientId: typeof clientId === "string" ? clientId : undefined,
					status: answer.status,
					...entry,
				}),
			);
			return respond(answer, request);
		};
		const refused = (
			route: ResponsesSiwcRecord["route"],
			reason: ResponsesSiwcRefusal,
			answer: Answer,
			extra: Partial<Entry> = {},
		): Response => note({ route, outcome: "refused", reason, ...extra }, answer);
		try {
			// Fixture policy: the route comes before admission, and any other form of either route is
			// another route.
			const post = request.method === "POST" && target === RESPONSES_SIWC_PATHS.responses;
			const get =
				request.method === "GET" && target === RESPONSES_SIWC_PATHS.models && bodiless(request);
			if (!post && !get)
				return refused("other", "route", errorAnswer("subscription_sharing_route_not_supported"));
			const route = post ? "responses" : "models";
			if (!active) return refused(route, "admission", endedAnswer(401, endedSession));
			if (!scopes.includes(SIWC_AUTH_PLAN_SCOPE))
				return refused(route, "scope", errorAnswer("chatpass_v2_scope_not_authorized"));
			if (get) {
				const step = take("models");
				const answer =
					step?.build({ model: "", content: "", seconds: seconds(), serial: serial(0) }) ?? listed;
				return note({ route, outcome: "served", step: step?.kind ?? "default" }, answer);
			}
			// Fixture policy: one code for every body and field problem, with the field's path as param.
			const unsupported = (
				reason: "body" | "field",
				param: string | null,
				names?: readonly (string | null)[],
			): Response =>
				refused(route, reason, errorAnswer("subscription_sharing_unsupported_capability", param), {
					param,
					fields: names,
				});
			if (!JSON_BODY.test(request.headers.get("content-type") ?? ""))
				return unsupported("body", null);
			const bytes =
				request.body === null ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());
			const body = parsed(bytes);
			if (body === undefined) return unsupported("body", null);
			const names = Object.freeze(Object.keys(body).slice(0, 64).map(identifier));
			const passed = checked(body, slugs, schema);
			if (typeof passed === "string") return unsupported("field", identifier(passed), names);
			const step = take("responses");
			if (step === undefined)
				return note(
					{ route, outcome: "exhausted", fields: names },
					fixtureAnswer("DYTEST script exhausted", "script_exhausted"),
				);
			serials += 1;
			return note(
				{ route, outcome: "served", step: step.kind, model: step.model, fields: names },
				step.build({ ...passed, seconds: seconds(), serial: serial(serials) }),
			);
		} finally {
			if (!noted) pending -= 1;
		}
	};

	// The responses-api fake's recorder takes the request's place before its handler reads the body.
	const forward = async (request: Request): Promise<Response> => {
		forwards += 1;
		const recorded = apiRecorder.record(request);
		const answered = handler(request);
		await Promise.allSettled([recorded, answered]);
		await recorded;
		return await answered;
	};

	const app = new Hono();
	app.onError((error) => {
		throw error;
	});
	// Routing is by value: any bearer this siwc-auth fake issued, as an access or a refresh token.
	app.all("*", (context) => {
		const request = context.req.raw;
		const token = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];
		if (token === undefined) return forward(request);
		const access = accessGrant.call(siwcAuth, token);
		const issued = access ?? refreshGrant.call(siwcAuth, token);
		if (issued === undefined) return forward(request);
		return plan(request, access?.state === "active", access?.scopes ?? [], issued.clientId);
	});

	const fake = createFake(app, {
		host: RESPONSES_API_HOST,
		recorder,
		faults,
		maxRequestBodyBytes: MAX_REQUEST,
	});
	const controls: Omit<ResponsesSiwcFake, keyof Fake> = {
		enqueue: (...steps) => enqueue("responses", steps),
		enqueueModels: (...steps) => enqueue("models", steps),
		queued: () =>
			Object.freeze({ responses: queues.responses.length, models: queues.models.length }),
		siwcRequests: () => Object.freeze([...records]),
		forwarded: () => forwards,
	};
	// The controls go on createFake's own object, so resolveFakeTransport still knows it.
	return Object.assign(fake, controls);
}
