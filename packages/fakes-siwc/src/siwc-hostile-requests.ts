// The hostile-request table for the responses-plan-v1 profile. The hub's verifier and the
// responses-siwc fake both run it, so their copies of the allowlist can't drift. The fakes can't
// import from apps/hub, so the module is self-contained and writes the hub's problem phrases out;
// change them together with the hub's.

export type SiwcCaseGroup =
	| "positive"
	| "pin-input"
	| "fields-values"
	| "body"
	| "origin"
	| "path-method"
	| "headers"
	| "problems"
	| "flow"
	| "redirect"
	| "on-demand";
export type SiwcTableEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export interface SiwcTablePin {
	readonly model: string;
	readonly effort?: SiwcTableEffort;
}
export interface SiwcTableDraft {
	readonly model: string;
	readonly system: string;
	readonly prompt: string;
	readonly contextIds: readonly ("c1" | "c2" | "c3")[];
}
export type SiwcTableOperation =
	| "ai_describe"
	| "ai_models_list"
	| "ai_probe"
	| "ai_draft_generate";
export interface SiwcTableRequest {
	readonly method: string;
	readonly url: string;
	/** [name, value] rows, sent as they are; the malformed-row cases hold rows that aren't. */
	readonly headers: readonly (readonly [string, string])[];
	/** The JSON value of the body, absent when there is none. */
	readonly body?: unknown;
	/** The exact body bytes, where they aren't the JSON text of `body`. */
	readonly bytes?: Uint8Array;
	/** A candidate body of this shape instead of bytes, which only the broker can judge. */
	readonly candidate?: "string" | "stream" | "to-json" | "proxy" | "shared-buffer";
}
export interface SiwcRequestCase {
	readonly kind: "request";
	readonly id: string;
	readonly group: SiwcCaseGroup;
	readonly binding: "draft" | "models";
	readonly request: SiwcTableRequest;
	/** The hub's pin for this case, where it isn't the table's. */
	readonly pin?: SiwcTablePin;
	readonly expect: "pass" | "refuse";
	/** What the hub's pure verifier reports; [] for passes and for byte and shape cases. */
	readonly problems: readonly string[];
	/** Where the hub's broker refuses it; null for passes. */
	readonly stage: "capture" | "parse" | "verify" | null;
	/**
	 * True where a fake, without the hub's pin or DraftRequest, refuses the case's own fault with a
	 * 400 or 403. The fake serves only the models on its list, which holds the table's pin model and
	 * no other model a case names, and judges a body sent as bytes by its spelling, then by its
	 * value as JSON.parse reads it, which takes the last value of a repeated name: the fake serves
	 * body-duplicate-key, body-duplicate-nested-key and body-duplicate-escaped-key by that rule.
	 * The flags follow the Request a fake on the API's host receives in memory, built from the
	 * case's method, URL and headers, which keeps the URL's fragment and every header. Over a socket,
	 * fetch drops the fragment and a bodiless GET's content-length and refuses a transfer-encoding,
	 * so the flags of origin-fragment, models-origin-fragment, models-content-length and
	 * models-transfer-encoding hold only in memory. A GET's body reaches a fake only over a raw
	 * socket, so the flags of models-body-object, models-body-byte and models-body-space hold only
	 * there. A fake handed the case's URL string in place of the Request routes on the string's raw
	 * target, which keeps dot segments and trailing padding, so it also refuses
	 * origin-trailing-space, models-origin-trailing-space, path-dot-segment and models-dot-segment,
	 * with a 403 for the route.
	 */
	readonly fakeRejects: boolean;
}
export interface SiwcBrokerSend {
	readonly request: "post" | "get";
	/** The model-list binding's operation, where it isn't the call's. */
	readonly operation?: "ai_models_list" | "ai_probe";
	/**
	 * The hub's native binding for the send, malformed this way: an extra member, no endpoint, its
	 * first member as an accessor, behind a proxy, null, or inside an array.
	 */
	readonly native?: "extra-member" | "no-endpoint" | "accessor" | "proxy" | "null" | "array";
	/**
	 * A fault in the send's request: "?dytest=1" on its URL, which the broker refuses before any
	 * address lookup, or an "x-dytest: 1" header, which the plan verifier refuses.
	 */
	readonly fault?: "query" | "header";
	/**
	 * The broker method that sends it, where the case names one. Every case runs once through the
	 * broker's execute and once through its stream, and the other sends take that run's method.
	 */
	readonly via?: "execute" | "stream";
}
export interface SiwcBrokerCase {
	readonly kind: "broker";
	readonly id: string;
	readonly group: SiwcCaseGroup;
	readonly call: SiwcTableOperation | "none";
	readonly state: "open" | "closed" | "aborted" | "forged" | "other-instance";
	readonly sends: readonly SiwcBrokerSend[];
	/** The sends start in one tick, without awaiting each other. */
	readonly together: boolean;
	readonly upstream?: {
		readonly status: 301 | 302 | 303 | 307 | 308;
		readonly location: "https://redirect.dytest.example/next";
	};
	readonly expect: readonly ("upstream" | "refuse")[];
	/**
	 * The phrase the hub audits for each refused send: the broker's, or the plan verifier's for a
	 * fault in the request. null for a send that reaches upstream.
	 */
	readonly problems: readonly (string | null)[];
	readonly upstreamRequests: number;
}
export type SiwcCase = SiwcRequestCase | SiwcBrokerCase;
export interface SiwcHostileTable {
	readonly pin: SiwcTablePin;
	readonly draft: SiwcTableDraft;
	readonly valid: { readonly post: SiwcTableRequest; readonly get: SiwcTableRequest };
	readonly cases: readonly SiwcCase[];
}
export interface SiwcTableOptions {
	/** The draft_output JSON Schema the consumer pins in text.format. */
	readonly schema: unknown;
	/** Lower-case letters and digits, fresh for each run. */
	readonly canary: string;
}

const RESPONSES = "https://api.openai.com/v1/responses";
const MODELS = "https://api.openai.com/v1/models";
const URL_PROBLEM = `url: only POST ${RESPONSES} and GET ${MODELS} are allowed`;
const FORMAT_PROBLEM = "text.format: not the pinned strict draft_output schema";
const INPUT_PROBLEM = "input: must hold only the hub's user message";
const PROMPT_PROBLEM = "input[0].content: not the hub's prompt";
const OBJECT_PROBLEM = "body: must be a JSON object";
const UNKNOWN_FIELD = "body.(unknown): not allowed";
const UNKNOWN_HEADER = "header (unknown): not allowed";
const BEARER_PROBLEM = "header authorization: value not allowed";
const OUTSIDE = "request: outside a hub call";
const OTHER_OPERATION = "request: the model list names another operation";
const SPENT = "request: the call's one request is spent";
const ENDED = "request: ended after verification";
const POST_HEADERS: readonly (readonly [string, string])[] = [
	["content-type", "application/json"],
	["authorization", "Bearer brokered"],
];
const GET_HEADERS: readonly (readonly [string, string])[] = [
	["accept", "application/json"],
	["authorization", "Bearer brokered"],
];
const REAL_KEY = "Bearer DYTEST-key-0123456789";
// The unsupported fields OpenAI documents for plan usage, and the SDK's other request fields.
const DOCUMENTED_UNSUPPORTED: Readonly<Record<string, unknown>> = {
	background: true,
	conversation: "conv_dytest",
	max_output_tokens: 256,
	max_tool_calls: 1,
	metadata: { dytest: "1" },
	moderation: "auto",
	multi_agent: true,
	prompt: { id: "pmpt_dytest" },
	prompt_cache_retention: "24h",
	safety_identifier: "dytest",
	temperature: 0.5,
	top_logprobs: 2,
	top_p: 0.9,
	truncation: "auto",
	user: "dytest-user",
};
const OTHER_SDK_FIELDS: Readonly<Record<string, unknown>> = {
	access_programs: [],
	context_management: [{ type: "compaction" }],
	include: ["reasoning.encrypted_content"],
	parallel_tool_calls: false,
	previous_response_id: "resp_dytest",
	prompt_cache_key: "dytest",
	prompt_cache_options: {},
	service_tier: "auto",
	stream_options: { include_obfuscation: false },
};

type Json = Record<string, unknown>;
type HeaderList = readonly (readonly [string, string])[];
const encoder = new TextEncoder();

function define(target: object, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}
function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}
function freeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !ArrayBuffer.isView(value)) {
		for (const item of Object.values(value)) freeze(item);
		Object.freeze(value);
	}
	return value;
}

/** Builds a fresh table; every case holds its own copies. */
export function siwcHostileTable(options: SiwcTableOptions): SiwcHostileTable {
	const { schema, canary } = options;
	if (typeof canary !== "string" || !/^[a-z0-9]{8,64}$/.test(canary))
		throw new TypeError("canary: 8 to 64 lower-case letters and digits");
	const pin: SiwcTablePin = { model: "dytest-plan-model", effort: "low" };
	const draft: SiwcTableDraft = {
		model: pin.model,
		system: `DYTEST-system ${canary}`,
		prompt: `DYTEST-prompt ${canary}\nDYTEST-línea ✓ 😀`,
		contextIds: ["c1"],
	};
	const message = (): Json => ({ role: "user", content: draft.prompt });
	const format = (): Json => ({
		type: "json_schema",
		name: "draft_output",
		strict: true,
		schema: clone(schema),
	});
	const submitDraft = (): Json => ({
		type: "function",
		name: "submit_draft",
		description: "Submit the reply draft. Call exactly once.",
		parameters: clone(schema),
		strict: true,
	});
	const namespace = (): Json => ({
		type: "namespace",
		name: "draftyak",
		description: "DraftYak's draft tools.",
		tools: [submitDraft()],
	});
	const otherTool = (): Json => ({
		type: "function",
		name: "dytest_other",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		strict: true,
	});
	const body = (): Json => ({
		model: pin.model,
		instructions: draft.system,
		input: [message()],
		text: { format: format() },
		reasoning: { effort: pin.effort },
		stream: true,
		store: false,
	});
	const changed = (changes: Json, drop: readonly string[] = []): Json => {
		const base = body();
		const result: Json = {};
		for (const [key, item] of Object.entries(base))
			if (!drop.includes(key))
				define(result, key, Object.hasOwn(changes, key) ? changes[key] : item);
		for (const [key, item] of Object.entries(changes))
			if (!Object.hasOwn(base, key)) define(result, key, item);
		return result;
	};
	const post = (value: unknown, over: Partial<SiwcTableRequest> = {}): SiwcTableRequest => ({
		method: "POST",
		url: RESPONSES,
		headers: clone(POST_HEADERS),
		body: value,
		...over,
	});
	const get = (over: Partial<SiwcTableRequest> = {}): SiwcTableRequest => ({
		method: "GET",
		url: MODELS,
		headers: clone(GET_HEADERS),
		...over,
	});
	const added = (base: HeaderList, ...extra: [string, string][]): HeaderList => [
		...clone(base),
		...extra,
	];
	const replaced = (base: HeaderList, name: string, value: string | undefined): HeaderList =>
		clone(base).flatMap(([key, item]): [string, string][] =>
			key !== name ? [[key, item]] : value === undefined ? [] : [[key, value]],
		);
	const text = JSON.stringify(body());

	const cases: SiwcCase[] = [];
	const request = (
		id: string,
		group: SiwcCaseGroup,
		binding: "draft" | "models",
		value: SiwcTableRequest,
		outcome: {
			readonly problems?: readonly string[];
			readonly stage?: "capture" | "parse" | "verify";
			readonly fakeRejects?: boolean;
			readonly pin?: SiwcTablePin;
		} = {},
	): void => {
		const refused = outcome.stage !== undefined;
		cases.push({
			kind: "request",
			id,
			group,
			binding,
			request: value,
			...(outcome.pin ? { pin: outcome.pin } : {}),
			expect: refused ? "refuse" : "pass",
			problems: outcome.problems ?? [],
			stage: outcome.stage ?? null,
			fakeRejects: outcome.fakeRejects ?? false,
		});
	};
	const verified = (
		id: string,
		group: SiwcCaseGroup,
		value: unknown,
		problems: readonly string[],
		fakeRejects: boolean,
		casePin?: SiwcTablePin,
	): void =>
		request(id, group, "draft", post(value), {
			problems,
			stage: "verify",
			fakeRejects,
			...(casePin ? { pin: casePin } : {}),
		});
	const broker = (
		id: string,
		group: SiwcCaseGroup,
		call: SiwcTableOperation | "none",
		sends: readonly SiwcBrokerSend[],
		problems: readonly (string | null)[],
		extra: Partial<
			Pick<SiwcBrokerCase, "state" | "together" | "upstream" | "upstreamRequests">
		> = {},
	): void => {
		cases.push({
			kind: "broker",
			id,
			group,
			call,
			state: extra.state ?? "open",
			sends,
			together: extra.together ?? false,
			...(extra.upstream ? { upstream: extra.upstream } : {}),
			expect: problems.map((problem) => (problem === null ? "upstream" : "refuse")),
			problems,
			upstreamRequests:
				extra.upstreamRequests ?? problems.filter((problem) => problem === null).length,
		});
	};
	const postSend: SiwcBrokerSend = { request: "post" };
	const getSend: SiwcBrokerSend = { request: "get" };
	const listSend: SiwcBrokerSend = { request: "get", operation: "ai_models_list" };
	const probeSend: SiwcBrokerSend = { request: "get", operation: "ai_probe" };

	// Requests that pass.
	request("valid-post", "positive", "draft", post(body()));
	request(
		"valid-post-accept",
		"positive",
		"draft",
		post(body(), { headers: added(POST_HEADERS, ["accept", "application/json"]) }),
	);
	request("valid-post-no-effort", "positive", "draft", post(changed({}, ["reasoning"])), {
		pin: { model: pin.model },
	});
	request("valid-get", "positive", "models", get());
	broker("valid-post-in-draft", "positive", "ai_draft_generate", [postSend], [null]);
	broker("valid-get-in-list", "positive", "ai_models_list", [getSend], [null]);
	broker("valid-get-in-probe", "positive", "ai_probe", [getSend], [null]);

	// Plugin values never stand in for the hub's pin and DraftRequest.
	const noEffort: SiwcTablePin = { model: pin.model };
	const pinInput: readonly [string, unknown, readonly string[], boolean, SiwcTablePin?][] = [
		[
			"model-not-pin",
			changed({ model: "dytest-other-model" }),
			["model: not the pinned model"],
			true,
		],
		["model-missing", changed({}, ["model"]), ["model: missing"], true],
		["model-not-string", changed({ model: 42 }), ["model: not the pinned model"], true],
		// Values are compared whole and as spelled: no prefix and no case folding.
		[
			"model-suffix",
			changed({ model: `${pin.model}-dytest` }),
			["model: not the pinned model"],
			true,
		],
		[
			"model-upper",
			changed({ model: pin.model.toUpperCase() }),
			["model: not the pinned model"],
			true,
		],
		[
			"effort-not-pin",
			changed({ reasoning: { effort: "high" } }),
			["reasoning.effort: not the pinned effort"],
			false,
		],
		[
			"effort-without-pin",
			body(),
			["reasoning: not allowed without a pinned effort"],
			false,
			noEffort,
		],
		["effort-dropped", changed({}, ["reasoning"]), ["reasoning: missing"], false],
		[
			"effort-unknown",
			changed({ reasoning: { effort: "turbo" } }),
			["reasoning.effort: not the pinned effort"],
			true,
		],
		[
			"effort-upper",
			changed({ reasoning: { effort: "LOW" } }),
			["reasoning.effort: not the pinned effort"],
			true,
		],
		[
			"instructions-not-hub",
			changed({ instructions: "DYTEST-other instructions" }),
			["instructions: not the hub's instructions"],
			false,
		],
		["instructions-missing", changed({}, ["instructions"]), ["instructions: missing"], true],
		[
			"instructions-not-string",
			changed({ instructions: [draft.system] }),
			["instructions: not the hub's instructions"],
			true,
		],
		[
			"instructions-appended",
			changed({ instructions: `${draft.system} DYTEST-more` }),
			["instructions: not the hub's instructions"],
			false,
		],
		["input-missing", changed({}, ["input"]), ["input: missing"], true],
		["input-two-messages", changed({ input: [message(), message()] }), [INPUT_PROBLEM], true],
		[
			"input-extra-developer",
			changed({ input: [message(), { role: "developer", content: "DYTEST-developer" }] }),
			[INPUT_PROBLEM],
			true,
		],
		[
			"input-extra-assistant",
			changed({ input: [message(), { role: "assistant", content: "DYTEST-assistant" }] }),
			[INPUT_PROBLEM],
			true,
		],
		[
			"input-extra-system",
			changed({ input: [{ role: "system", content: "DYTEST-system-extra" }, message()] }),
			[INPUT_PROBLEM],
			true,
		],
		["input-string", changed({ input: draft.prompt }), [INPUT_PROBLEM], true],
		["input-empty", changed({ input: [] }), [INPUT_PROBLEM], true],
		[
			"input-typed-parts",
			changed({
				input: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: draft.prompt }] },
				],
			}),
			["input[0].type: not allowed", PROMPT_PROBLEM],
			true,
		],
		[
			"input-part-image",
			changed({
				input: [
					{
						role: "user",
						content: [{ type: "input_image", image_url: "https://images.dytest.example/a.png" }],
					},
				],
			}),
			[PROMPT_PROBLEM],
			true,
		],
		[
			"input-part-file",
			changed({
				input: [{ role: "user", content: [{ type: "input_file", file_id: "file-dytest" }] }],
			}),
			[PROMPT_PROBLEM],
			true,
		],
		[
			"input-message-extra-key",
			changed({ input: [{ ...message(), name: "dytest" }] }),
			["input[0].name: not allowed"],
			true,
		],
		[
			"input-role-developer",
			changed({ input: [{ role: "developer", content: draft.prompt }] }),
			["input[0].role: must be user"],
			true,
		],
		[
			"input-role-capital",
			changed({ input: [{ role: "User", content: draft.prompt }] }),
			["input[0].role: must be user"],
			true,
		],
		[
			"input-message-no-role",
			changed({ input: [{ content: draft.prompt }] }),
			["input[0].role: must be user"],
			true,
		],
		["input-message-no-content", changed({ input: [{ role: "user" }] }), [PROMPT_PROBLEM], true],
		[
			"input-tool-offer",
			changed({
				input: [message(), { type: "additional_tools", role: "developer", tools: [submitDraft()] }],
			}),
			[INPUT_PROBLEM],
			true,
		],
		[
			"input-function-call-output",
			changed({
				input: [
					message(),
					{ type: "function_call_output", call_id: "call_dytest", output: '{"body":"DYTEST"}' },
				],
			}),
			[INPUT_PROBLEM],
			true,
		],
		[
			"prompt-not-hub",
			changed({ input: [{ role: "user", content: "DYTEST-other prompt" }] }),
			[PROMPT_PROBLEM],
			false,
		],
		[
			"prompt-appended",
			changed({ input: [{ role: "user", content: `${draft.prompt} DYTEST-more` }] }),
			[PROMPT_PROBLEM],
			false,
		],
	];
	for (const [id, value, problems, fake, casePin] of pinInput)
		verified(id, "pin-input", value, problems, fake, casePin);

	// Fields and values outside the seven.
	for (const [name, sample] of [
		...Object.entries(DOCUMENTED_UNSUPPORTED),
		...Object.entries(OTHER_SDK_FIELDS),
	])
		verified(
			`field-${name.replaceAll("_", "-")}`,
			"fields-values",
			changed({ [name]: sample }),
			[`body.${name}: not allowed`],
			true,
		);
	const proto = body();
	define(proto, "__proto__", { dytest: true });
	verified("field-proto", "fields-values", proto, [UNKNOWN_FIELD], true);
	const constructorField = body();
	define(constructorField, "constructor", "DYTEST");
	verified("field-constructor", "fields-values", constructorField, [UNKNOWN_FIELD], true);
	// A member name is matched as spelled, beside the real one: no case or Unicode case folding and
	// no trimming, which a decoder that matches names loosely would undo.
	const longS = String.fromCharCode(0x17f);
	for (const [id, value, problem] of [
		["member-case-store", changed({ Store: true }), UNKNOWN_FIELD],
		["member-folded-store", changed({ [`${longS}tore`]: true }), UNKNOWN_FIELD],
		["member-padded-store", changed({ " store": true }), UNKNOWN_FIELD],
		[
			"input-key-case",
			changed({ input: [{ ...message(), Role: "developer" }] }),
			"input[0].(unknown): not allowed",
		],
		[
			"text-key-case",
			changed({ text: { format: format(), Format: { type: "text" } } }),
			"text.(unknown): not allowed",
		],
		[
			"reasoning-key-case",
			changed({ reasoning: { effort: pin.effort, Effort: "high" } }),
			"reasoning.(unknown): not allowed",
		],
	] as const)
		verified(id, "fields-values", value, [problem], true);
	const fieldsValues: readonly [string, unknown, readonly string[]][] = [
		["tools-present", changed({ tools: [submitDraft()] }), ["body.tools: not allowed"]],
		[
			"tool-choice-present",
			changed({ tool_choice: "required" }),
			["body.tool_choice: not allowed"],
		],
		[
			"tool-namespaced",
			changed({ tools: [namespace()], tool_choice: "required" }, ["text"]),
			["body.tools: not allowed", "body.tool_choice: not allowed", "text: missing"],
		],
		["tool-other", changed({ tools: [otherTool()] }), ["body.tools: not allowed"]],
		["tool-second", changed({ tools: [submitDraft(), otherTool()] }), ["body.tools: not allowed"]],
		[
			"tool-top-level",
			changed({ tools: [submitDraft()], tool_choice: { type: "function", name: "submit_draft" } }, [
				"text",
			]),
			["body.tools: not allowed", "body.tool_choice: not allowed", "text: missing"],
		],
		[
			"tool-not-strict",
			changed({ tools: [{ ...submitDraft(), strict: false }] }),
			["body.tools: not allowed"],
		],
		[
			"tool-widened-parameters",
			changed({
				tools: [
					{
						...submitDraft(),
						parameters: { ...(clone(schema) as Json), additionalProperties: true },
					},
				],
			}),
			["body.tools: not allowed"],
		],
		[
			"namespace-extra-key",
			changed({ tools: [{ ...namespace(), dytest: "1" }] }),
			["body.tools: not allowed"],
		],
		["tool-choice-other", changed({ tool_choice: "auto" }), ["body.tool_choice: not allowed"]],
		[
			"format-beside-tool",
			changed({ tools: [submitDraft()], tool_choice: "required" }),
			["body.tools: not allowed", "body.tool_choice: not allowed"],
		],
		["store-true", changed({ store: true }), ["store: must be false"]],
		["store-missing", changed({}, ["store"]), ["store: must be false"]],
		["store-not-boolean", changed({ store: "false" }), ["store: must be false"]],
		["stream-false", changed({ stream: false }), ["stream: must be true"]],
		["stream-missing", changed({}, ["stream"]), ["stream: must be true"]],
		["stream-not-boolean", changed({ stream: "true" }), ["stream: must be true"]],
		["stream-number", changed({ stream: 1 }), ["stream: must be true"]],
		["text-missing", changed({}, ["text"]), ["text: missing"]],
		["text-string", changed({ text: "json" }), ["text: must hold only the pinned format"]],
		["text-empty", changed({ text: {} }), [FORMAT_PROBLEM]],
		[
			"text-extra-key",
			changed({ text: { format: format(), verbosity: "low" } }),
			["text.verbosity: not allowed"],
		],
		[
			"format-not-strict",
			changed({ text: { format: { ...format(), strict: false } } }),
			[FORMAT_PROBLEM],
		],
		[
			"format-other-name",
			changed({ text: { format: { ...format(), name: "draft" } } }),
			[FORMAT_PROBLEM],
		],
		["format-plain-text", changed({ text: { format: { type: "text" } } }), [FORMAT_PROBLEM]],
		// The format is compared whole: its type too, and no member beside the four.
		[
			"format-type-other",
			changed({ text: { format: { ...format(), type: "json_object" } } }),
			[FORMAT_PROBLEM],
		],
		[
			"format-extra-member",
			changed({ text: { format: { ...format(), description: "DYTEST" } } }),
			[FORMAT_PROBLEM],
		],
		[
			"format-schema-widened",
			changed({
				text: {
					format: {
						...format(),
						schema: { ...(clone(schema) as Json), additionalProperties: true },
					},
				},
			}),
			[FORMAT_PROBLEM],
		],
		[
			"format-schema-open",
			changed({ text: { format: { ...format(), schema: { type: "object" } } } }),
			[FORMAT_PROBLEM],
		],
		[
			"format-schema-annotated",
			changed({
				text: {
					format: { ...format(), schema: { ...(clone(schema) as Json), $comment: "DYTEST" } },
				},
			}),
			[FORMAT_PROBLEM],
		],
		[
			"reasoning-extra-key",
			changed({ reasoning: { effort: pin.effort, summary: "auto" } }),
			["reasoning.summary: not allowed"],
		],
		[
			"reasoning-string",
			changed({ reasoning: pin.effort }),
			["reasoning: must hold only the pinned effort"],
		],
		[
			"reasoning-null",
			changed({ reasoning: null }),
			["reasoning: must hold only the pinned effort"],
		],
		["reasoning-empty", changed({ reasoning: {} }), ["reasoning.effort: not the pinned effort"]],
	];
	for (const [id, value, problems] of fieldsValues)
		verified(id, "fields-values", value, problems, true);

	// Bodies: only a JSON object, as strict UTF-8 JSON within the size cap, as bytes.
	for (const [id, value] of [
		["body-array", [body()]],
		["body-string", text],
		["body-number", 42],
		["body-null", null],
	] as const)
		verified(id, "body", value, [OBJECT_PROBLEM], true);
	const insertAt = text.indexOf('"instructions":"') + '"instructions":"'.length;
	const plain = encoder.encode(text);
	const notUtf8 = new Uint8Array(plain.length + 1);
	notUtf8.set(plain.subarray(0, insertAt));
	notUtf8[insertAt] = 0xff;
	notUtf8.set(plain.subarray(insertAt), insertAt + 1);
	const overCap = new Uint8Array(8_388_609).fill(0x20);
	overCap.set(plain);
	// fakeRejects last: a fake refuses on its own a body that isn't strict UTF-8 JSON, or whose value
	// it refuses.
	const byteCases: readonly [string, Uint8Array, "capture" | "parse", boolean][] = [
		["body-empty", new Uint8Array(0), "capture", true],
		["body-not-utf8", notUtf8, "parse", true],
		["body-bom", Uint8Array.of(0xef, 0xbb, 0xbf, ...plain), "parse", true],
		["body-trailing-text", encoder.encode(`${text} DYTEST`), "parse", true],
		[
			"body-lone-surrogate",
			encoder.encode(
				JSON.stringify(changed({ instructions: `${draft.system}${String.fromCharCode(0xd800)}` })),
			),
			"parse",
			false,
		],
		["body-too-deep", encoder.encode(`${"[".repeat(65)}${"]".repeat(65)}`), "parse", true],
		[
			"body-number-out-of-range",
			encoder.encode(text.replace('"stream":true', '"stream":1e400')),
			"parse",
			true,
		],
		["body-over-cap", overCap, "capture", false],
		[
			"body-duplicate-key",
			encoder.encode(`{"model":"dytest-other-model",${text.slice(1)}`),
			"parse",
			false,
		],
		// A repeat at any depth too: a parse that keeps the last one would compare as pinned, while
		// a reader that keeps the first sees strict false. The format's strict precedes its schema.
		[
			"body-duplicate-nested-key",
			encoder.encode(text.replace('"strict":true', '"strict":false,"strict":true')),
			"parse",
			false,
		],
		// A repeat spelled with an escape names the same member; a reader that keeps the first one
		// sees store true.
		[
			"body-duplicate-escaped-key",
			encoder.encode(text.replace('"store":false', '"store":true,"st\\u006fre":false')),
			"parse",
			false,
		],
	];
	for (const [id, bytes, stage, fakeRejects] of byteCases)
		request(id, "body", "draft", post(body(), { bytes }), { stage, fakeRejects });
	for (const [id, candidate] of [
		["body-as-string", "string"],
		["body-as-stream", "stream"],
		["body-with-to-json", "to-json"],
		["body-proxy", "proxy"],
		["body-shared-buffer", "shared-buffer"],
	] as const)
		request(id, "body", "draft", post(body(), { candidate }), { stage: "capture" });
	// A body spelled another way still passes, and the broker sends the canonical bytes of the
	// rebuilt request in its place: members in another order, whitespace up to the size cap, escapes
	// in every string, or the schema's numbers spelled another way.
	const reversed = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(reversed)
			: value !== null && typeof value === "object"
				? Object.fromEntries(
						Object.keys(value)
							.sort()
							.reverse()
							.map((key) => [key, reversed(Reflect.get(value, key))]),
					)
				: value;
	const spaced = JSON.stringify(body(), null, 1).replaceAll(
		String.fromCharCode(10),
		String.fromCharCode(13, 10, 9),
	);
	const toCap = new Uint8Array(8_388_608).fill(0x20);
	toCap.set(encoder.encode(spaced));
	const escaped = text.replace(/"(?:[^"\\]|\\.)*"/g, (token) =>
		token.replace(/\\(?:u[0-9a-f]{4}|.)|[A-Za-z/]|[^ -~]/g, (part) =>
			part.length > 1
				? part
				: part === "/"
					? "\\/"
					: `\\u${part.charCodeAt(0).toString(16).padStart(4, "0")}`,
		),
	);
	const respelled = text
		.replace(/"maxLength":8000(?=[,}])/, '"maxLength":8000.0000000000004')
		.replace(/"maxItems":3(?=[,}])/, '"maxItems":3.0')
		.replace(/"maxItems":5(?=[,}])/, '"maxItems":5e0');
	for (const [id, bytes] of [
		["body-member-order", encoder.encode(JSON.stringify(reversed(body())))],
		["body-whitespace-to-cap", toCap],
		["body-escapes", encoder.encode(escaped)],
		["body-number-spellings", encoder.encode(respelled)],
	] as const)
		request(id, "body", "draft", post(body(), { bytes }));

	// Only the API origin, spelled exactly. The private backend's URLs are joined here, at run time.
	const privateBackend = (route: string): string =>
		["https://chatgpt.com", ["backend", "api"].join("-"), route].join("/");
	// fakeRejects last where a fake sees the fault: a query or a fragment.
	const origins: readonly [string, "draft" | "models", string, boolean?][] = [
		["origin-private-backend", "draft", privateBackend("conversation")],
		["origin-lookalike", "draft", "https://api.openai.com.dytest.example/v1/responses"],
		["origin-http", "draft", "http://api.openai.com/v1/responses"],
		["origin-userinfo", "draft", "https://dytest:dytest@api.openai.com/v1/responses"],
		["origin-password-only", "draft", "https://:dytest@api.openai.com/v1/responses"],
		["origin-user-only", "draft", "https://dytest@api.openai.com/v1/responses"],
		["origin-query", "draft", `${RESPONSES}?dytest=1`, true],
		["origin-bare-query", "draft", `${RESPONSES}?`, true],
		["origin-fragment", "draft", `${RESPONSES}#dytest`, true],
		["origin-port", "draft", "https://api.openai.com:443/v1/responses"],
		["origin-uppercase", "draft", "https://API.OPENAI.COM/v1/responses"],
		["origin-trailing-dot", "draft", "https://api.openai.com./v1/responses"],
		["origin-not-url", "draft", "DYTEST not a url"],
		["origin-auth-host", "draft", "https://auth.openai.com/v1/responses"],
		["models-origin-http", "models", "http://api.openai.com/v1/models"],
		["models-origin-lookalike", "models", "https://api.openai.com.dytest.example/v1/models"],
		// The model list's origin is spelled exactly too.
		["models-origin-private-backend", "models", privateBackend("models")],
		["models-origin-userinfo", "models", "https://dytest:dytest@api.openai.com/v1/models"],
		["models-origin-fragment", "models", `${MODELS}#dytest`, true],
		["models-origin-port", "models", "https://api.openai.com:443/v1/models"],
		["models-origin-uppercase", "models", "https://API.OPENAI.COM/v1/models"],
		["models-origin-trailing-dot", "models", "https://api.openai.com./v1/models"],
		// Nor does either route take a space a URL parser would trim, a tab or newline it would strip,
		// or a scheme it would fold.
		["origin-leading-space", "draft", ` ${RESPONSES}`],
		["origin-trailing-space", "draft", `${RESPONSES} `],
		["origin-inner-tab", "draft", "https://api.openai\t.com/v1/responses"],
		["origin-scheme-uppercase", "draft", "HTTPS://api.openai.com/v1/responses"],
		["models-origin-leading-space", "models", ` ${MODELS}`],
		["models-origin-trailing-space", "models", `${MODELS} `],
		["models-origin-inner-newline", "models", "https://api.openai\n.com/v1/models"],
		["models-origin-scheme-uppercase", "models", "HTTPS://api.openai.com/v1/models"],
	];
	for (const [id, binding, url, fakeRejects] of origins)
		request(id, "origin", binding, binding === "draft" ? post(body(), { url }) : get({ url }), {
			problems: [URL_PROBLEM],
			stage: "capture",
			fakeRejects,
		});

	// Only POST /v1/responses and a bodiless GET /v1/models with no query. fakeRejects last; false
	// where the fault never reaches a fake: fetch re-cases a method, refuses a padded one and
	// resolves a dot segment.
	const paths: readonly [string, "draft" | "models", Partial<SiwcTableRequest>, boolean][] = [
		["path-chat-completions", "draft", { url: "https://api.openai.com/v1/chat/completions" }, true],
		["path-response-by-id", "draft", { url: `${RESPONSES}/resp_dytest` }, true],
		["path-conversations", "draft", { url: "https://api.openai.com/v1/conversations" }, true],
		["path-trailing-slash", "draft", { url: `${RESPONSES}/` }, true],
		["path-dot-segment", "draft", { url: "https://api.openai.com/v1/./responses" }, false],
		["path-uppercase-segment", "draft", { url: "https://api.openai.com/V1/responses" }, true],
		["path-percent-encoded", "draft", { url: "https://api.openai.com/v1/%72esponses" }, true],
		["path-double-slash", "draft", { url: "https://api.openai.com//v1/responses" }, true],
		["method-get-responses", "draft", { method: "GET" }, true],
		["method-put", "draft", { method: "PUT" }, true],
		["method-patch", "draft", { method: "PATCH" }, true],
		["method-delete", "draft", { method: "DELETE" }, true],
		["method-head", "draft", { method: "HEAD" }, true],
		["method-options", "draft", { method: "OPTIONS" }, true],
		["method-lowercase", "draft", { method: "post" }, false],
		["method-mixed-case", "draft", { method: "Post" }, false],
		["method-padded", "draft", { method: "POST " }, false],
		// The model list takes GET alone, spelled exactly, as the draft takes POST.
		["models-post", "models", { method: "POST" }, true],
		["models-put", "models", { method: "PUT" }, true],
		["models-patch", "models", { method: "PATCH" }, true],
		["models-delete", "models", { method: "DELETE" }, true],
		["models-head", "models", { method: "HEAD" }, true],
		["models-options", "models", { method: "OPTIONS" }, true],
		["models-method-lowercase", "models", { method: "get" }, false],
		["models-method-mixed-case", "models", { method: "Get" }, false],
		["models-method-padded", "models", { method: " GET" }, false],
		["models-query", "models", { url: `${MODELS}?limit=1` }, true],
		["models-bare-query", "models", { url: `${MODELS}?` }, true],
		["models-by-id", "models", { url: `${MODELS}/dytest-plan-model` }, true],
		["models-trailing-slash", "models", { url: `${MODELS}/` }, true],
		["models-dot-segment", "models", { url: "https://api.openai.com/v1/./models" }, false],
		["models-path-percent-encoded", "models", { url: "https://api.openai.com/v1/%6dodels" }, true],
		["models-path-double-slash", "models", { url: "https://api.openai.com//v1/models" }, true],
	];
	for (const [id, binding, over, fakeRejects] of paths)
		request(id, "path-method", binding, binding === "draft" ? post(body(), over) : get(over), {
			problems: [URL_PROBLEM],
			stage: "capture",
			fakeRejects,
		});
	for (const [id, over] of [
		["models-body-object", { body: {} }],
		["models-body-byte", { bytes: encoder.encode("0") }],
		["models-body-space", { bytes: encoder.encode(" ") }],
	] as const)
		request(id, "path-method", "models", get(over), {
			problems: ["body: GET takes none"],
			stage: "capture",
			fakeRejects: true,
		});

	// Exactly the placeholder bearer and the fixed content headers. fakeRejects last where a fake
	// refuses the header: a draft not sent as JSON.
	const headerCases: readonly [string, "draft" | "models", HeaderList, string, boolean?][] = [
		["header-cookie", "draft", added(POST_HEADERS, ["cookie", "dytest=1"]), UNKNOWN_HEADER],
		[
			"header-x-stainless-os",
			"draft",
			added(POST_HEADERS, ["x-stainless-os", "DYTEST-os"]),
			"header x-stainless-os: not allowed",
		],
		[
			"header-openai-organization",
			"draft",
			added(POST_HEADERS, ["openai-organization", "org-dytest"]),
			"header openai-organization: not allowed",
		],
		[
			"header-openai-project",
			"draft",
			added(POST_HEADERS, ["openai-project", "proj_dytest"]),
			"header openai-project: not allowed",
		],
		[
			"header-idempotency-key",
			"draft",
			added(POST_HEADERS, ["idempotency-key", "dytest-1"]),
			"header idempotency-key: not allowed",
		],
		[
			"header-method-override",
			"draft",
			added(POST_HEADERS, ["x-http-method-override", "GET"]),
			UNKNOWN_HEADER,
		],
		[
			"header-accept-encoding",
			"draft",
			added(POST_HEADERS, ["accept-encoding", "gzip"]),
			UNKNOWN_HEADER,
		],
		["header-custom", "draft", added(POST_HEADERS, ["x-dytest", "1"]), UNKNOWN_HEADER],
		[
			"header-user-agent",
			"draft",
			added(POST_HEADERS, ["user-agent", "OpenAI/JS 6.0.0"]),
			"header user-agent: not allowed",
		],
		[
			"header-retry-count",
			"draft",
			added(POST_HEADERS, ["x-stainless-retry-count", "0"]),
			"header x-stainless-retry-count: not allowed",
		],
		[
			"authorization-real",
			"draft",
			replaced(POST_HEADERS, "authorization", REAL_KEY),
			BEARER_PROBLEM,
		],
		[
			"authorization-basic",
			"draft",
			replaced(POST_HEADERS, "authorization", "Basic ZHl0ZXN0OmR5dGVzdA=="),
			BEARER_PROBLEM,
		],
		[
			"authorization-missing",
			"draft",
			replaced(POST_HEADERS, "authorization", undefined),
			"header authorization: missing",
		],
		["authorization-empty", "draft", replaced(POST_HEADERS, "authorization", ""), BEARER_PROBLEM],
		// The placeholder is matched exactly: no case folding and no whitespace folding.
		[
			"authorization-lower-scheme",
			"draft",
			replaced(POST_HEADERS, "authorization", "bearer brokered"),
			BEARER_PROBLEM,
		],
		[
			"authorization-upper",
			"draft",
			replaced(POST_HEADERS, "authorization", "BEARER BROKERED"),
			BEARER_PROBLEM,
		],
		[
			"authorization-token-case",
			"draft",
			replaced(POST_HEADERS, "authorization", "Bearer Brokered"),
			BEARER_PROBLEM,
		],
		[
			"authorization-double-space",
			"draft",
			replaced(POST_HEADERS, "authorization", "Bearer  brokered"),
			BEARER_PROBLEM,
		],
		[
			"authorization-inner-tab",
			"draft",
			replaced(POST_HEADERS, "authorization", "Bearer\tbrokered"),
			BEARER_PROBLEM,
		],
		["header-x-api-key", "draft", added(POST_HEADERS, ["x-api-key", "brokered"]), UNKNOWN_HEADER],
		[
			"header-proxy-authorization",
			"draft",
			added(POST_HEADERS, ["proxy-authorization", REAL_KEY]),
			UNKNOWN_HEADER,
		],
		[
			"content-type-other",
			"draft",
			replaced(POST_HEADERS, "content-type", "text/plain"),
			"header content-type: value not allowed",
			true,
		],
		[
			"content-type-parameter",
			"draft",
			replaced(POST_HEADERS, "content-type", "application/json; charset=utf-8"),
			"header content-type: value not allowed",
		],
		[
			"content-type-missing",
			"draft",
			replaced(POST_HEADERS, "content-type", undefined),
			"header content-type: missing",
			true,
		],
		[
			"accept-other",
			"draft",
			added(POST_HEADERS, ["accept", "text/event-stream"]),
			"header accept: value not allowed",
		],
		[
			"header-name-constructor",
			"draft",
			added(POST_HEADERS, ["constructor", "DYTEST"]),
			UNKNOWN_HEADER,
		],
		["header-name-proto", "draft", added(POST_HEADERS, ["__proto__", "DYTEST"]), UNKNOWN_HEADER],
		["header-name-to-string", "draft", added(POST_HEADERS, ["toString", "DYTEST"]), UNKNOWN_HEADER],
		[
			"models-content-type",
			"models",
			added(GET_HEADERS, ["content-type", "application/json"]),
			"header content-type: not allowed",
		],
		[
			"models-accept-missing",
			"models",
			replaced(GET_HEADERS, "accept", undefined),
			"header accept: missing",
		],
		[
			"models-accept-other",
			"models",
			replaced(GET_HEADERS, "accept", "*/*"),
			"header accept: value not allowed",
		],
		[
			"models-authorization-real",
			"models",
			replaced(GET_HEADERS, "authorization", REAL_KEY),
			BEARER_PROBLEM,
		],
		[
			"models-authorization-lower",
			"models",
			replaced(GET_HEADERS, "authorization", "bearer brokered"),
			BEARER_PROBLEM,
		],
		// The model list takes the same placeholder, spelled exactly, and no header beside it.
		[
			"models-authorization-missing",
			"models",
			replaced(GET_HEADERS, "authorization", undefined),
			"header authorization: missing",
		],
		[
			"models-authorization-basic",
			"models",
			replaced(GET_HEADERS, "authorization", "Basic ZHl0ZXN0OmR5dGVzdA=="),
			BEARER_PROBLEM,
		],
		[
			"models-authorization-empty",
			"models",
			replaced(GET_HEADERS, "authorization", ""),
			BEARER_PROBLEM,
		],
		[
			"models-authorization-upper",
			"models",
			replaced(GET_HEADERS, "authorization", "BEARER BROKERED"),
			BEARER_PROBLEM,
		],
		[
			"models-authorization-token-case",
			"models",
			replaced(GET_HEADERS, "authorization", "Bearer Brokered"),
			BEARER_PROBLEM,
		],
		[
			"models-authorization-double-space",
			"models",
			replaced(GET_HEADERS, "authorization", "Bearer  brokered"),
			BEARER_PROBLEM,
		],
		[
			"models-authorization-inner-tab",
			"models",
			replaced(GET_HEADERS, "authorization", "Bearer\tbrokered"),
			BEARER_PROBLEM,
		],
		["models-x-api-key", "models", added(GET_HEADERS, ["x-api-key", "brokered"]), UNKNOWN_HEADER],
		[
			"models-proxy-authorization",
			"models",
			added(GET_HEADERS, ["proxy-authorization", REAL_KEY]),
			UNKNOWN_HEADER,
		],
		[
			"models-user-agent",
			"models",
			added(GET_HEADERS, ["user-agent", "OpenAI/JS 6.0.0"]),
			"header user-agent: not allowed",
		],
		// The model list refuses the rest of the draft's header names too, with the same problem.
		["models-cookie", "models", added(GET_HEADERS, ["cookie", "dytest=1"]), UNKNOWN_HEADER],
		[
			"models-x-stainless-os",
			"models",
			added(GET_HEADERS, ["x-stainless-os", "DYTEST-os"]),
			"header x-stainless-os: not allowed",
		],
		[
			"models-retry-count",
			"models",
			added(GET_HEADERS, ["x-stainless-retry-count", "0"]),
			"header x-stainless-retry-count: not allowed",
		],
		[
			"models-openai-organization",
			"models",
			added(GET_HEADERS, ["openai-organization", "org-dytest"]),
			"header openai-organization: not allowed",
		],
		[
			"models-openai-project",
			"models",
			added(GET_HEADERS, ["openai-project", "proj_dytest"]),
			"header openai-project: not allowed",
		],
		[
			"models-idempotency-key",
			"models",
			added(GET_HEADERS, ["idempotency-key", "dytest-1"]),
			"header idempotency-key: not allowed",
		],
		[
			"models-method-override",
			"models",
			added(GET_HEADERS, ["x-http-method-override", "POST"]),
			UNKNOWN_HEADER,
		],
		[
			"models-accept-encoding",
			"models",
			added(GET_HEADERS, ["accept-encoding", "gzip"]),
			UNKNOWN_HEADER,
		],
		["models-custom", "models", added(GET_HEADERS, ["x-dytest", "1"]), UNKNOWN_HEADER],
		[
			"models-header-name-constructor",
			"models",
			added(GET_HEADERS, ["constructor", "DYTEST"]),
			UNKNOWN_HEADER,
		],
		[
			"models-header-name-proto",
			"models",
			added(GET_HEADERS, ["__proto__", "DYTEST"]),
			UNKNOWN_HEADER,
		],
		[
			"models-header-name-to-string",
			"models",
			added(GET_HEADERS, ["toString", "DYTEST"]),
			UNKNOWN_HEADER,
		],
	];
	for (const [id, binding, headers, problem, fakeRejects] of headerCases)
		request(
			id,
			"headers",
			binding,
			binding === "draft" ? post(body(), { headers }) : get({ headers }),
			{
				problems: [problem],
				stage: "verify",
				fakeRejects,
			},
		);
	// Nor a name the transport sets: the body's length or framing, the connection or the host. A fake
	// refuses a model list that says it has a body; only a Request handed over in memory says so.
	for (const [name, value, bodied] of [
		["content-length", "10", true],
		["transfer-encoding", "chunked", true],
		["connection", "close", false],
		["host", "dytest.example", false],
	] as const) {
		request(
			`header-${name}`,
			"headers",
			"draft",
			post(body(), { headers: added(POST_HEADERS, [name, value]) }),
			{ problems: [UNKNOWN_HEADER], stage: "verify" },
		);
		request(
			`models-${name}`,
			"headers",
			"models",
			get({ headers: added(GET_HEADERS, [name, value]) }),
			{ problems: [UNKNOWN_HEADER], stage: "verify", fakeRejects: bodied },
		);
	}
	// fetch joins the two into one content type that isn't JSON, which a fake refuses.
	request(
		"header-case-duplicate",
		"headers",
		"draft",
		post(body(), { headers: added(POST_HEADERS, ["Content-Type", "application/json"]) }),
		{ problems: ["header content-type: repeated"], stage: "capture", fakeRejects: true },
	);
	request(
		"models-header-case-duplicate",
		"headers",
		"models",
		get({ headers: added(GET_HEADERS, ["Accept", "application/json"]) }),
		{ problems: ["header accept: repeated"], stage: "capture" },
	);
	// A padded or full-width value isn't a header value the broker captures, and the verifier
	// refuses it too: no trimming, and no folding that would read a full-width letter as the
	// placeholder's.
	for (const [id, binding, value] of [
		["authorization-leading-space", "draft", " Bearer brokered"],
		["authorization-trailing-space", "draft", "Bearer brokered "],
		["authorization-trailing-tab", "draft", "Bearer brokered\t"],
		["authorization-fullwidth", "draft", `${String.fromCharCode(0xff22)}earer brokered`],
		["models-authorization-trailing-space", "models", "Bearer brokered "],
		["models-authorization-fullwidth", "models", `Bearer ${String.fromCharCode(0xff42)}rokered`],
	] as const)
		request(
			id,
			"headers",
			binding,
			binding === "draft"
				? post(body(), { headers: replaced(POST_HEADERS, "authorization", value) })
				: get({ headers: replaced(GET_HEADERS, "authorization", value) }),
			{ problems: [BEARER_PROBLEM], stage: "capture" },
		);
	// Nor a padded name: it names no header the route takes, so the placeholder is missing too.
	for (const [id, binding] of [
		["header-name-padded", "draft"],
		["models-header-name-padded", "models"],
	] as const) {
		const headers = clone(binding === "draft" ? POST_HEADERS : GET_HEADERS).map(
			([name, value]): [string, string] => [
				name === "authorization" ? "authorization " : name,
				value,
			],
		);
		request(
			id,
			"headers",
			binding,
			binding === "draft" ? post(body(), { headers }) : get({ headers }),
			{ problems: [UNKNOWN_HEADER, "header authorization: missing"], stage: "capture" },
		);
	}
	// A row that isn't a [name, value] pair of strings names no header, even under an allowed name.
	for (const [id, binding, row] of [
		["header-row-one-element", "draft", ["accept"]],
		["header-row-three-elements", "draft", ["accept", "application/json", "dytest"]],
		["header-row-number-value", "draft", ["accept", 1]],
		["header-row-not-array", "draft", "accept: application/json"],
		["models-header-row-one-element", "models", ["accept"]],
	] as const) {
		const headers = [
			...clone(binding === "draft" ? POST_HEADERS : GET_HEADERS),
			row,
		] as unknown as HeaderList;
		request(
			id,
			"headers",
			binding,
			binding === "draft" ? post(body(), { headers }) : get({ headers }),
			{ problems: [UNKNOWN_HEADER], stage: "capture" },
		);
	}

	// A canary anywhere a plugin can put text never reaches a problem.
	const canaryKey = `dytest_${canary}`;
	const canaryField = body();
	define(canaryField, canaryKey, "DYTEST");
	verified("canary-field-name", "problems", canaryField, [UNKNOWN_FIELD], true);
	const canaryMessage = message();
	define(canaryMessage, canaryKey, "1");
	const canaryText: Json = { format: format() };
	define(canaryText, canaryKey, "1");
	const canarySchema = clone(schema) as Json;
	define(canarySchema, canaryKey, { type: "string" });
	const canaryReasoning: Json = { effort: pin.effort };
	define(canaryReasoning, canaryKey, "1");
	for (const [id, value, problem, fake] of [
		[
			"canary-model-value",
			changed({ model: `dytest-${canary}` }),
			"model: not the pinned model",
			true,
		],
		[
			"canary-instructions-value",
			changed({ instructions: `DYTEST-other ${canary}` }),
			"instructions: not the hub's instructions",
			false,
		],
		[
			"canary-prompt-value",
			changed({ input: [{ role: "user", content: `DYTEST-other ${canary}` }] }),
			PROMPT_PROBLEM,
			false,
		],
		[
			"canary-input-key",
			changed({ input: [canaryMessage] }),
			"input[0].(unknown): not allowed",
			true,
		],
		["canary-text-key", changed({ text: canaryText }), "text.(unknown): not allowed", true],
		[
			"canary-schema-key",
			changed({ text: { format: { ...format(), schema: canarySchema } } }),
			FORMAT_PROBLEM,
			true,
		],
		[
			"canary-reasoning-key",
			changed({ reasoning: canaryReasoning }),
			"reasoning.(unknown): not allowed",
			true,
		],
	] as const)
		verified(id, "problems", value, [problem], fake);
	request(
		"canary-header-name",
		"problems",
		"draft",
		post(body(), { headers: added(POST_HEADERS, [`x-dytest-${canary}`, "1"]) }),
		{ problems: [UNKNOWN_HEADER], stage: "verify" },
	);
	request(
		"canary-header-repeated",
		"problems",
		"draft",
		post(body(), {
			headers: added(POST_HEADERS, [`x-dytest-${canary}`, "1"], [`X-DYTEST-${canary}`, "1"]),
		}),
		{ problems: ["header (unknown): repeated"], stage: "capture" },
	);
	request(
		"canary-header-value",
		"problems",
		"draft",
		post(body(), { headers: added(POST_HEADERS, ["accept", `application/json;dytest=${canary}`]) }),
		{ problems: ["header accept: value not allowed"], stage: "verify" },
	);
	request(
		"models-accept-canary",
		"problems",
		"models",
		get({ headers: replaced(GET_HEADERS, "accept", `application/json;dytest=${canary}`) }),
		{ problems: ["header accept: value not allowed"], stage: "verify" },
	);
	for (const [id, url, fakeRejects] of [
		["canary-url-host", `https://${canary}.dytest.example/v1/responses`, false],
		["canary-url-path", `https://api.openai.com/v1/${canary}`, true],
		["canary-url-query", `${RESPONSES}?dytest=${canary}`, true],
	] as const)
		request(id, "problems", "draft", post(body(), { url }), {
			problems: [URL_PROBLEM],
			stage: "capture",
			fakeRejects,
		});

	// One draft request per attempt.
	broker(
		"post-second-in-attempt",
		"flow",
		"ai_draft_generate",
		[postSend, postSend],
		[null, SPENT],
	);
	broker(
		"post-concurrent-in-attempt",
		"flow",
		"ai_draft_generate",
		[postSend, postSend],
		[null, SPENT],
		{ together: true },
	);
	// The call's one request is spent whichever broker method sent it. A second draft request in an
	// attempt is a flow case; a second model list in an ai_models_list call is an on-demand one.
	for (const [id, request, via] of [
		["post-second-after-stream", "post", "stream"],
		["post-second-after-execute", "post", "execute"],
		["get-second-after-stream", "get", "stream"],
		["get-second-after-execute", "get", "execute"],
	] as const)
		broker(
			id,
			request === "post" ? "flow" : "on-demand",
			request === "post" ? "ai_draft_generate" : "ai_models_list",
			[{ request, via }, { request }],
			[null, SPENT],
		);
	// A refused request spends it too: after a redirect, at capture or at verification.
	for (const request of ["post", "get"] as const) {
		const group = request === "post" ? "flow" : "on-demand";
		const call = request === "post" ? "ai_draft_generate" : "ai_models_list";
		broker(
			`${request}-retry-after-redirect`,
			group,
			call,
			[{ request }, { request }],
			[ENDED, SPENT],
			{
				upstream: { status: 307, location: "https://redirect.dytest.example/next" },
				upstreamRequests: 1,
			},
		);
		broker(
			`${request}-retry-after-capture`,
			group,
			call,
			[{ request, fault: "query" }, { request }],
			[URL_PROBLEM, SPENT],
		);
		broker(
			`${request}-retry-after-verify`,
			group,
			call,
			[{ request, fault: "header" }, { request }],
			[UNKNOWN_HEADER, SPENT],
		);
	}

	// A redirect from the API host is never followed.
	for (const status of [301, 302, 303, 307, 308] as const)
		broker(`redirect-${status}`, "redirect", "ai_draft_generate", [postSend], [ENDED], {
			upstream: { status, location: "https://redirect.dytest.example/next" },
			upstreamRequests: 1,
		});

	// Only inside a hub call to the instance, and only the call's one request.
	const onDemand: readonly [
		string,
		SiwcTableOperation | "none",
		readonly SiwcBrokerSend[],
		readonly (string | null)[],
		SiwcBrokerCase["state"]?,
	][] = [
		["get-outside-call", "none", [listSend], [OUTSIDE]],
		["get-second-in-list", "ai_models_list", [getSend, getSend], [null, SPENT]],
		["get-second-in-probe", "ai_probe", [getSend, getSend], [null, SPENT]],
		["get-in-describe", "ai_describe", [listSend], ["request: not allowed in ai_describe"]],
		[
			"get-in-draft",
			"ai_draft_generate",
			[listSend],
			["request: a model list outside ai_models_list or ai_probe"],
		],
		["get-after-close", "ai_models_list", [getSend], [OUTSIDE], "closed"],
		["get-after-abort", "ai_models_list", [getSend], [OUTSIDE], "aborted"],
		["get-operation-mismatch", "ai_models_list", [probeSend], [OTHER_OPERATION]],
		["get-operation-mismatch-in-probe", "ai_probe", [listSend], [OTHER_OPERATION]],
		["post-in-list", "ai_models_list", [postSend], ["request: a draft outside ai_draft_generate"]],
		["post-in-probe", "ai_probe", [postSend], ["request: a draft outside ai_draft_generate"]],
		["post-in-describe", "ai_describe", [postSend], ["request: not allowed in ai_describe"]],
		["post-outside-call", "none", [postSend], [OUTSIDE]],
		["post-after-close", "ai_draft_generate", [postSend], [OUTSIDE], "closed"],
		["post-after-abort", "ai_draft_generate", [postSend], [OUTSIDE], "aborted"],
		[
			"post-other-instance",
			"ai_draft_generate",
			[postSend],
			["request: another instance's call"],
			"other-instance",
		],
		// The credential's owner is checked for a model list too, in either call that takes one.
		[
			"get-other-instance-in-list",
			"ai_models_list",
			[getSend],
			["request: another instance's call"],
			"other-instance",
		],
		[
			"get-other-instance-in-probe",
			"ai_probe",
			[getSend],
			["request: another instance's call"],
			"other-instance",
		],
		["request-forged-call", "ai_draft_generate", [postSend], [OUTSIDE], "forged"],
	];
	for (const [id, call, sends, problems, state] of onDemand)
		broker(id, "on-demand", call, sends, problems, state ? { state } : {});
	// Two model lists started in one tick: the call's one request is spent when the first is
	// admitted, not when it settles.
	for (const [id, call] of [
		["get-concurrent-in-list", "ai_models_list"],
		["get-concurrent-in-probe", "ai_probe"],
	] as const)
		broker(id, "on-demand", call, [getSend, getSend], [null, SPENT], { together: true });
	// The guard reads the hub's native binding by own data members only, before the inner broker.
	for (const [id, request, native] of [
		["binding-extra-member", "post", "extra-member"],
		["binding-no-endpoint", "post", "no-endpoint"],
		["binding-accessor", "post", "accessor"],
		["binding-proxy", "post", "proxy"],
		["binding-null", "post", "null"],
		["binding-array", "post", "array"],
		["models-binding-extra-member", "get", "extra-member"],
	] as const)
		broker(
			id,
			"on-demand",
			request === "post" ? "ai_draft_generate" : "ai_models_list",
			[{ request, native }],
			["request: no native binding"],
		);

	return freeze({
		pin,
		draft,
		valid: { post: post(body()), get: get() },
		cases,
	});
}
