import { isProxy } from "node:util/types";
import type { DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import { canonicalize, JCS_MAX_DEPTH } from "@draftyak/protocol/jcs";

// The ChatGPT-plan profile's request verifier: pure, with no I/O, clock or mutable state. A
// passing draft request is rebuilt from the hub's pin and DraftRequest; plugin values authorize
// nothing. The hub's draft schema comes in through createSiwcVerifier.

export const SIWC_PROFILE = "responses-plan-v1";
export const SIWC_RESPONSES_URL = "https://api.openai.com/v1/responses";
export const SIWC_MODELS_URL = "https://api.openai.com/v1/models";
export type SiwcEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const SIWC_EFFORTS: readonly SiwcEffort[] = Object.freeze([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);
export const SIWC_BODY_FIELDS: readonly string[] = Object.freeze([
	"model",
	"instructions",
	"input",
	"text",
	"reasoning",
	"stream",
	"store",
]);
export const SIWC_URL_PROBLEM =
	"url: only POST https://api.openai.com/v1/responses and GET https://api.openai.com/v1/models are allowed";

// Problems repeat only the API's own names; anything else could be content and shows as (unknown).
const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));
const VOCABULARY = words(`model instructions input tools tool_choice text reasoning stream store
	access_programs background context_management conversation include max_output_tokens
	max_tool_calls metadata moderation multi_agent parallel_tool_calls previous_response_id prompt
	prompt_cache_key prompt_cache_options prompt_cache_retention safety_identifier service_tier
	stream_options temperature top_logprobs top_p truncation user type role content text name
	description parameters strict format schema effort summary verbosity id phase status
	defer_loading allowed_callers async output_schema`);
const HEADER_VOCABULARY = words(`accept content-type user-agent authorization
	x-stainless-retry-count x-stainless-timeout x-stainless-lang x-stainless-package-version
	x-stainless-os x-stainless-arch x-stainless-runtime x-stainless-runtime-version
	x-stainless-helper-method openai-organization openai-project idempotency-key`);
export const SIWC_VOCABULARY: ReadonlySet<string> = new Set(VOCABULARY);
export const SIWC_HEADER_VOCABULARY: ReadonlySet<string> = new Set(HEADER_VOCABULARY);

const BODY_FIELDS: ReadonlySet<string> = new Set(SIWC_BODY_FIELDS);
const EFFORTS: ReadonlySet<unknown> = new Set<unknown>(SIWC_EFFORTS);
const named = (name: string): string => (VOCABULARY.has(name) ? name : "(unknown)");
const headerNamed = (name: string): string => (HEADER_VOCABULARY.has(name) ? name : "(unknown)");

export interface SiwcPin {
	readonly model: string;
	readonly effort?: SiwcEffort;
}
export interface SiwcRequest {
	readonly method: string;
	readonly url: string;
	readonly headers: readonly (readonly [string, string])[];
	/** The parsed JSON value; absent when the request has none. */
	readonly body?: unknown;
}
export type SiwcVerdict =
	| { readonly ok: true; readonly request: SiwcRequest }
	| { readonly ok: false; readonly problems: readonly string[] };
export interface SiwcVerifier {
	/** The one definition of the draft request the hub sends under this profile. */
	readonly siwcDraftBody: (
		pin: SiwcPin,
		input: Pick<DraftRequest, "system" | "prompt">,
	) => Record<string, unknown>;
	/**
	 * Checks one request under the profile. A passing request comes back as a new frozen one: a draft
	 * POST needs the hub's pin and DraftRequest and passes only with the body rebuilt from them; a
	 * bodiless model-list GET passes as its method, URL and header rows. Problems come from a closed
	 * set that names only the API's own field and header names.
	 */
	readonly verify: (request: SiwcRequest, pin?: SiwcPin, input?: DraftRequest) => SiwcVerdict;
}

// Own data properties only, so no getter, trap or inherited member runs or counts.
function own(value: unknown, key: string): unknown {
	if (value === null || typeof value !== "object" || isProxy(value)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

// Whether reading `key` could run code or give a value: an own member or one of Object.prototype,
// data or accessor, read by descriptor only. A proxy or any other prototype counts without a look.
function present(value: unknown, key: string): boolean {
	if (value === null || typeof value !== "object") return false;
	if (isProxy(value)) return true;
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== null && prototype !== Object.prototype) return true;
	const descriptor =
		Object.getOwnPropertyDescriptor(value, key) ??
		(prototype === null ? undefined : Object.getOwnPropertyDescriptor(Object.prototype, key));
	if (!descriptor) return false;
	return !Object.hasOwn(descriptor, "value") || descriptor.value !== undefined;
}

// As in JSON, symbol-keyed and non-enumerable members aren't members; an enumerable accessor
// refuses the value.
function members(value: unknown): ReadonlyMap<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || isProxy(value) || Array.isArray(value))
		return undefined;
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const result = new Map<string, unknown>();
	for (const key of Reflect.ownKeys(value)) {
		const descriptor =
			typeof key === "string" ? Object.getOwnPropertyDescriptor(value, key) : undefined;
		if (!descriptor?.enumerable) continue;
		if (!Object.hasOwn(descriptor, "value")) return undefined;
		result.set(key as string, descriptor.value);
	}
	return result;
}

function items(value: unknown): readonly unknown[] | undefined {
	if (value === null || typeof value !== "object" || isProxy(value) || !Array.isArray(value))
		return undefined;
	if (Object.getPrototypeOf(value) !== Array.prototype) return undefined;
	const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (typeof length !== "number") return undefined;
	const result: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !Object.hasOwn(descriptor, "value")) return undefined;
		result.push(descriptor.value);
	}
	return result;
}

// A detached copy of plain JSON data, or a throw; canonicalize then reads no caller code.
function copy(value: unknown, depth: number): unknown {
	if (
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	)
		return value;
	if (depth >= JCS_MAX_DEPTH) throw new RangeError("too deep");
	const list = items(value);
	if (list) return list.map((item) => copy(item, depth + 1));
	const record = members(value);
	if (!record) throw new TypeError("not JSON data");
	const result: Record<string, unknown> = Object.create(null);
	for (const [key, item] of record)
		Object.defineProperty(result, key, { value: copy(item, depth + 1), enumerable: true });
	return result;
}

function same(actual: unknown, expected: string): boolean {
	try {
		return canonicalize(copy(actual, 0)) === expected;
	} catch {
		return false;
	}
}

function canonical(value: unknown): string | undefined {
	try {
		return canonicalize(value);
	} catch {
		return undefined;
	}
}

interface Draft {
	readonly pin: SiwcPin;
	readonly input: Pick<DraftRequest, "model" | "system" | "prompt">;
}

function pinned(pin: unknown, input: unknown): Draft | undefined {
	const model = own(pin, "model"),
		effort = own(pin, "effort"),
		draftModel = own(input, "model"),
		system = own(input, "system"),
		prompt = own(input, "prompt");
	if (
		typeof model !== "string" ||
		typeof draftModel !== "string" ||
		typeof system !== "string" ||
		typeof prompt !== "string" ||
		(effort !== undefined && !EFFORTS.has(effort))
	)
		return undefined;
	return {
		pin: effort === undefined ? { model } : { model, effort: effort as SiwcEffort },
		input: { model: draftModel, system, prompt },
	};
}

function checkBody(body: unknown, draft: Draft, format: string, problems: Set<string>): void {
	const fields = members(body);
	if (!fields) {
		problems.add("body: must be a JSON object");
		return;
	}
	for (const key of fields.keys())
		if (!BODY_FIELDS.has(key)) problems.add(`body.${named(key)}: not allowed`);
	const { pin, input } = draft;
	if (!fields.has("model")) problems.add("model: missing");
	else if (!same(fields.get("model"), canonical(pin.model) ?? ""))
		problems.add("model: not the pinned model");
	if (!fields.has("instructions")) problems.add("instructions: missing");
	else if (!same(fields.get("instructions"), canonical(input.system) ?? ""))
		problems.add("instructions: not the hub's instructions");
	checkInput(fields, input, problems);
	checkText(fields, format, problems);
	checkReasoning(fields, pin, problems);
	if (fields.get("stream") !== true) problems.add("stream: must be true");
	if (fields.get("store") !== false) problems.add("store: must be false");
}

function checkInput(
	fields: ReadonlyMap<string, unknown>,
	input: Draft["input"],
	problems: Set<string>,
): void {
	if (!fields.has("input")) {
		problems.add("input: missing");
		return;
	}
	const list = items(fields.get("input"));
	const message = list?.length === 1 ? members(list[0]) : undefined;
	if (!message) {
		problems.add("input: must hold only the hub's user message");
		return;
	}
	for (const key of message.keys())
		if (key !== "role" && key !== "content") problems.add(`input[0].${named(key)}: not allowed`);
	if (message.get("role") !== "user") problems.add("input[0].role: must be user");
	if (!same(message.get("content"), canonical(input.prompt) ?? ""))
		problems.add("input[0].content: not the hub's prompt");
}

function checkText(
	fields: ReadonlyMap<string, unknown>,
	format: string,
	problems: Set<string>,
): void {
	if (!fields.has("text")) {
		problems.add("text: missing");
		return;
	}
	const text = members(fields.get("text"));
	if (!text) {
		problems.add("text: must hold only the pinned format");
		return;
	}
	for (const key of text.keys())
		if (key !== "format") problems.add(`text.${named(key)}: not allowed`);
	if (!text.has("format") || !same(text.get("format"), format))
		problems.add("text.format: not the pinned strict draft_output schema");
}

function checkReasoning(
	fields: ReadonlyMap<string, unknown>,
	pin: SiwcPin,
	problems: Set<string>,
): void {
	if (pin.effort === undefined) {
		if (fields.has("reasoning")) problems.add("reasoning: not allowed without a pinned effort");
		return;
	}
	if (!fields.has("reasoning")) {
		problems.add("reasoning: missing");
		return;
	}
	const reasoning = members(fields.get("reasoning"));
	if (!reasoning) {
		problems.add("reasoning: must hold only the pinned effort");
		return;
	}
	for (const key of reasoning.keys())
		if (key !== "effort") problems.add(`reasoning.${named(key)}: not allowed`);
	if (reasoning.get("effort") !== pin.effort)
		problems.add("reasoning.effort: not the pinned effort");
}

type Header = readonly [string, string];
interface HeaderRule {
	readonly value: string;
	readonly required: boolean;
}
// M2.19's hardened rules: no user-agent, x-stainless-* or other free-form header.
const POST_HEADERS: ReadonlyMap<string, HeaderRule> = new Map([
	["content-type", { value: "application/json", required: true }],
	["authorization", { value: "Bearer brokered", required: true }],
	["accept", { value: "application/json", required: false }],
]);
const GET_HEADERS: ReadonlyMap<string, HeaderRule> = new Map([
	["accept", { value: "application/json", required: true }],
	["authorization", { value: "Bearer brokered", required: true }],
]);

function headerRows(raw: unknown): readonly (Header | undefined)[] {
	return (items(raw) ?? []).map((row): Header | undefined => {
		const pair = items(row);
		const name = pair?.[0];
		const value = pair?.[1];
		return pair?.length === 2 && typeof name === "string" && typeof value === "string"
			? [name.toLowerCase(), value]
			: undefined;
	});
}

function checkHeaders(
	rows: readonly (Header | undefined)[],
	rules: ReadonlyMap<string, HeaderRule>,
	problems: Set<string>,
): void {
	const values = new Map<string, string[]>();
	for (const row of rows) {
		if (!row) {
			problems.add("header (unknown): not allowed");
			continue;
		}
		const [name, value] = row;
		const seen = values.get(name);
		if (seen) seen.push(value);
		else values.set(name, [value]);
	}
	for (const [name, seen] of values) {
		const rule = rules.get(name);
		if (seen.length > 1) problems.add(`header ${headerNamed(name)}: repeated`);
		else if (!rule) problems.add(`header ${headerNamed(name)}: not allowed`);
		else if (seen[0] !== rule.value) problems.add(`header ${headerNamed(name)}: value not allowed`);
	}
	for (const [name, rule] of rules)
		if (rule.required && !values.has(name)) problems.add(`header ${name}: missing`);
}

function frozen<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) frozen(item);
		Object.freeze(value);
	}
	return value;
}

/**
 * The verifier for the hub's draft schema, which `schema` gives once; each body gets its own plain
 * JSON copy of it.
 */
export function createSiwcVerifier(schema: () => Record<string, unknown>): SiwcVerifier {
	const SCHEMA = JSON.stringify(schema());
	const format = (): Record<string, unknown> => ({
		type: "json_schema",
		name: "draft_output",
		strict: true,
		schema: JSON.parse(SCHEMA),
	});
	const FORMAT = canonicalize(format());

	function siwcDraftBody(
		pin: SiwcPin,
		input: Pick<DraftRequest, "system" | "prompt">,
	): Record<string, unknown> {
		return {
			model: pin.model,
			instructions: input.system,
			input: [{ role: "user", content: input.prompt }],
			text: { format: format() },
			...(pin.effort === undefined ? {} : { reasoning: { effort: pin.effort } }),
			stream: true,
			store: false,
		};
	}

	function verify(request: SiwcRequest, pin?: SiwcPin, input?: DraftRequest): SiwcVerdict {
		const problems = new Set<string>();
		const method = own(request, "method");
		const url = own(request, "url");
		if (
			!(method === "POST" && url === SIWC_RESPONSES_URL) &&
			!(method === "GET" && url === SIWC_MODELS_URL)
		)
			problems.add(SIWC_URL_PROBLEM);
		// A request off both routes takes the rule its URL names, else the one its method names.
		const rule =
			url === SIWC_RESPONSES_URL
				? "POST"
				: url === SIWC_MODELS_URL
					? "GET"
					: method === "POST" || method === "GET"
						? method
						: undefined;
		const rows = rule ? headerRows(own(request, "headers")) : [];
		let draft: Draft | undefined;
		if (rule === "POST") {
			draft = pinned(pin, input);
			if (!draft) problems.add("request: no pinned draft");
			else {
				if (draft.pin.model !== draft.input.model)
					problems.add("model: the hub's draft names another model");
				checkBody(own(request, "body"), draft, FORMAT, problems);
			}
			checkHeaders(rows, POST_HEADERS, problems);
		} else if (rule === "GET") {
			// A model list takes no body, so none may be readable on the request, own or inherited.
			if (present(request, "body")) problems.add("body: GET takes none");
			if (input !== undefined) problems.add("request: a model list takes no draft");
			checkHeaders(rows, GET_HEADERS, problems);
		}
		if (problems.size > 0)
			return Object.freeze({ ok: false, problems: Object.freeze([...problems]) });
		const headers = rows
			.filter((row): row is Header => row !== undefined)
			.map(([name, value]): Header => [name, value]);
		if (rule === "GET" || !draft)
			return Object.freeze({
				ok: true,
				request: frozen({ method: "GET", url: SIWC_MODELS_URL, headers }),
			});
		return Object.freeze({
			ok: true,
			request: frozen({
				method: "POST",
				url: SIWC_RESPONSES_URL,
				headers,
				body: siwcDraftBody(draft.pin, draft.input),
			}),
		});
	}

	return Object.freeze({ siwcDraftBody, verify });
}
