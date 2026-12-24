import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { createSecureContext } from "node:tls";
import { isArrayBuffer } from "node:util/types";
import {
	HostFetchParams,
	type HostFetchResult,
	type HostStreamChunk,
} from "@draftyak/protocol/host-channel";
import { canonicalize, isCanonical, parseStrict } from "@draftyak/protocol/jcs";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { hostFetch } from "@draftyak/sdk/fetch";
import { memoryHost } from "@draftyak/sdk/host";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type SiwcBrokerCase,
	type SiwcBrokerSend,
	type SiwcRequestCase,
	type SiwcTableRequest,
	siwcHostileTable,
} from "../../../packages/fakes-siwc/src/siwc-hostile-requests.ts";
import { type CredentialBinding, CredentialVault } from "../../hub/src/credentials/vault.ts";
import {
	createProviderHttpBroker,
	type ProviderHttpBroker,
	ProviderHttpError,
	type ProviderHttpStream,
	type ProviderStreamSink,
} from "../../hub/src/index.ts";
import { newId } from "../../hub/src/kernel/ids.ts";
import { copyBytes, MAX_AI_REQUEST_BYTES } from "../../hub/src/plugins/broker/ai/boundary.ts";
import {
	type AiCandidateRequest,
	type AiRequestBinding,
	AiVerificationError,
	createAiProfileRegistry,
	createBuiltinAiProfileRegistry,
	verifyAiRequest,
} from "../../hub/src/plugins/broker/ai/index.ts";
import {
	compatibleSchema,
	messagesSchema,
	responsesSchema,
} from "../../hub/src/plugins/broker/ai/schemas.ts";
import { refuse } from "../../hub/src/plugins/broker/ai/types.ts";
import { builtinRegistrations } from "../../hub/src/plugins/broker/ai/verifiers.ts";
import { withNetworkTestHooks } from "../../hub/src/plugins/broker/network/test-context.ts";
import { requireLoopbackNetworkGuard } from "../../hub/test/helpers/loopback-network.ts";
import { createTlsFixture } from "../../hub/test/plugins/broker/tls-fixture.ts";
import { siwcBoundary } from "../src/boundary.ts";
import {
	createSiwcBroker,
	type SiwcAudit,
	type SiwcCall,
	type SiwcDenial,
	type SiwcOperation,
	type SiwcPlanBroker,
} from "../src/broker.ts";
import {
	SIWC_EFFORTS,
	SIWC_HEADER_VOCABULARY,
	SIWC_MODELS_URL,
	SIWC_PROFILE,
	SIWC_RESPONSES_URL,
	SIWC_URL_PROBLEM,
	SIWC_VOCABULARY,
	type SiwcPin,
	type SiwcRequest,
} from "../src/verifier.ts";

// The vault stands in with a provider key and counts each read; provider-http.ts captures the
// vault method when it loads.
const vault = vi.hoisted(() => ({ reads: 0, key: `DYTEST-${crypto.randomUUID()}` }));
vi.mock("../../hub/src/credentials/vault.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hub/src/credentials/vault.ts")>();
	const withCredential: typeof actual.CredentialVault.prototype.withCredential = async (
		reference,
		binding,
		request,
		use,
	) => {
		vault.reads++;
		const signal = request.signal ?? new AbortController().signal;
		return use(
			{ kind: "provider-key", key: vault.key },
			{ reference, binding, generation: 1, signal },
		);
	};
	actual.CredentialVault.prototype.withCredential = withCredential;
	return { ...actual };
});

// One broker for the file, over the hub's own classes and seam files.
const {
	beginSiwcCall,
	closeSiwcCall,
	createSiwcAiProfileRegistry,
	guardSiwcPlanBroker,
	siwcDraftBody,
	verify,
} = createSiwcBroker(
	Object.freeze({
		createAiProfileRegistry,
		builtinRegistrations,
		refuse,
		AiVerificationError,
		ProviderHttpError,
		responsesSchema,
	}),
);
const canary = randomBytes(12).toString("hex");
const table = siwcHostileTable({ schema: responsesSchema(), canary });
const encoder = new TextEncoder();
const requestCases = table.cases.filter(
	(entry): entry is SiwcRequestCase => entry.kind === "request",
);
const brokerCases = table.cases.filter((entry): entry is SiwcBrokerCase => entry.kind === "broker");
const byId = new Map(table.cases.map((entry) => [entry.id, entry]));
const pinned = { address: "8.8.8.8", family: 4 as const };
const instance = newId();
const credential: CredentialBinding = {
	ownerKind: "provider",
	ownerId: instance,
	kind: "provider-key",
};

const OUTSIDE = "request: outside a hub call";
const UNREADABLE = "request: can't be read";
const BEFORE = "request: refused before verification";
const ENDED = "request: ended after verification";
const NOT_PLAN = "request: not a plan binding";
const NO_BINDING = "request: no native binding";
const GUARD_PROBLEMS: ReadonlySet<string> = new Set([
	OUTSIDE,
	"request: another instance's call",
	"request: not allowed in ai_describe",
	NO_BINDING,
	"request: a draft outside ai_draft_generate",
	"request: a model list outside ai_models_list or ai_probe",
	"request: the model list names another operation",
	NOT_PLAN,
	"request: the call's one request is spent",
	UNREADABLE,
	BEFORE,
	ENDED,
]);
const FIXED_PROBLEMS: ReadonlySet<string> = new Set([
	SIWC_URL_PROBLEM,
	"body: must be a JSON object",
	"body: GET takes none",
	"model: missing",
	"model: not the pinned model",
	"model: the hub's draft names another model",
	"instructions: missing",
	"instructions: not the hub's instructions",
	"input: missing",
	"input: must hold only the hub's user message",
	"input[0].role: must be user",
	"input[0].content: not the hub's prompt",
	"text: missing",
	"text: must hold only the pinned format",
	"text.format: not the pinned strict draft_output schema",
	"reasoning: not allowed without a pinned effort",
	"reasoning: missing",
	"reasoning: must hold only the pinned effort",
	"reasoning.effort: not the pinned effort",
	"stream: must be true",
	"store: must be false",
	"request: no pinned draft",
	"request: a model list takes no draft",
]);
const TEMPLATES: readonly (readonly [RegExp, ReadonlySet<string>])[] = [
	[/^body\.(.+): not allowed$/, SIWC_VOCABULARY],
	[/^input\[0\]\.(.+): not allowed$/, SIWC_VOCABULARY],
	[/^text\.(.+): not allowed$/, SIWC_VOCABULARY],
	[/^reasoning\.(.+): not allowed$/, SIWC_VOCABULARY],
	[/^header (.+): (?:not allowed|value not allowed|missing|repeated)$/, SIWC_HEADER_VOCABULARY],
];
function closedPhrase(problem: string, guard: boolean): boolean {
	if (FIXED_PROBLEMS.has(problem) || (guard && GUARD_PROBLEMS.has(problem))) return true;
	return TEMPLATES.some(([pattern, vocabulary]) => {
		const name = pattern.exec(problem)?.[1];
		return name !== undefined && (name === "(unknown)" || vocabulary.has(name));
	});
}
const secrets = (): readonly string[] => [
	canary,
	table.draft.model,
	table.draft.system,
	table.draft.prompt,
	vault.key,
];

// The TLS test upstream poses as the API host and records what reaches it.
interface Received {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingMessage["headers"];
	readonly body: string;
}
const upstream = {
	connections: 0,
	closed: 0,
	sni: [] as string[],
	requests: [] as Received[],
};
const resolved: string[] = [];
const denials: SiwcDenial[] = [];
let sinkThrows = false;
type Reply = (request: IncomingMessage, response: ServerResponse) => void;
const okReply: Reply = (_, response) => {
	response.setHeader("content-type", "application/json");
	response.end('{"object":"list","data":[]}');
};
let reply: Reply = okReply;
let socketClosed: () => void = () => undefined;
let tls: Awaited<ReturnType<typeof createTlsFixture>>;
let server: Server | undefined;
let port = 0;
const sockets = new Set<Socket>();
const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
	vi.spyOn(console, name),
);
const sink = (denial: SiwcDenial): void => {
	denials.push(denial);
	if (sinkThrows) throw new Error(`DYTEST-sink ${canary}`);
};
let inner: ProviderHttpBroker;
let guarded: SiwcPlanBroker;
const cleanups: (() => void)[] = [];

beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	tls = await createTlsFixture(["api.openai.com"]);
	const peer = createServer(
		{
			key: tls.key,
			cert: tls.cert,
			SNICallback(name, callback) {
				upstream.sni.push(name);
				callback(null, createSecureContext({ key: tls.key, cert: tls.cert }));
			},
		},
		(request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.once("end", () => {
				upstream.requests.push({
					method: request.method ?? "",
					path: request.url ?? "",
					headers: request.headers,
					body: Buffer.concat(chunks).toString(),
				});
				reply(request, response);
			});
		},
	);
	peer.on("connection", (socket: Socket) => {
		upstream.connections++;
		sockets.add(socket);
		socket.once("close", () => {
			sockets.delete(socket);
			upstream.closed++;
			socketClosed();
		});
	});
	await new Promise<void>((resolve, reject) => {
		peer.once("error", reject);
		peer.listen(0, "127.0.0.1", resolve);
	});
	server = peer;
	port = (peer.address() as AddressInfo).port;
	inner = createProviderHttpBroker({
		registry: createSiwcAiProfileRegistry(sink),
		vault: Object.create(CredentialVault.prototype) as CredentialVault,
		networkPolicy: { deniedAddresses: [], deniedPorts: [] },
	});
	guarded = guardSiwcPlanBroker(inner, sink);
});
afterAll(async () => {
	inner?.close();
	const closed = new Promise<void>((resolve) =>
		server ? server.close(() => resolve()) : resolve(),
	);
	for (const socket of sockets) socket.destroy();
	await closed;
	for (const spy of consoleSpies) spy.mockRestore();
});
beforeEach(() => {
	vault.reads = 0;
	upstream.connections = 0;
	upstream.closed = 0;
	upstream.sni.length = 0;
	upstream.requests.length = 0;
	resolved.length = 0;
	denials.length = 0;
	sinkThrows = false;
	reply = okReply;
	socketClosed = () => undefined;
});
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	// Nothing a plugin wrote reaches a denial or a console, and the canary reaches upstream only
	// inside the bodies of requests that passed.
	for (const denial of denials) {
		for (const problem of denial.problems) expect(closedPhrase(problem, true), problem).toBe(true);
		for (const secret of secrets()) expect(JSON.stringify(denial)).not.toContain(secret);
	}
	for (const spy of consoleSpies)
		for (const secret of secrets()) expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
	for (const received of upstream.requests) {
		expect(received.path).not.toContain(canary);
		expect(JSON.stringify(received.headers)).not.toContain(canary);
	}
});

function net<T>(run: () => T): T {
	return withNetworkTestHooks(
		{
			ca: tls.ca,
			resolve: async (host) => {
				resolved.push(host);
				if (host !== "api.openai.com") throw new Error("DYTEST-unexpected-host");
				return [pinned];
			},
			dial: () => ({ address: "127.0.0.1", family: 4, port }),
		},
		run,
	);
}
function open(operation: SiwcOperation, signal = new AbortController().signal): SiwcCall {
	const call = beginSiwcCall({ instance, operation, signal });
	cleanups.push(() => closeSiwcCall(call));
	return call;
}
function draftBinding(pin: SiwcPin = table.pin): Record<string, unknown> {
	return {
		draft: { ...table.draft, contextIds: [...table.draft.contextIds] },
		settings:
			pin.effort === undefined ? { kind: "responses" } : { kind: "responses", effort: pin.effort },
		endpoint: SIWC_RESPONSES_URL,
	};
}
function listBinding(operation: "ai_models_list" | "ai_probe"): Record<string, unknown> {
	return {
		operation,
		configuration: { profile: SIWC_PROFILE, endpoint: "https://api.openai.com/v1" },
		input: {},
	};
}
function bytesOf(request: SiwcTableRequest): Uint8Array | undefined {
	if (request.bytes) return Uint8Array.from(request.bytes);
	return request.body === undefined ? undefined : encoder.encode(JSON.stringify(request.body));
}
// What reaches the API for a passing draft: the canonical form of the request the verifier rebuilt.
function rebuilt(pin: SiwcPin = table.pin): string {
	return canonicalize(siwcDraftBody(pin, table.draft));
}
let trapCalls = 0;
function candidate(request: SiwcTableRequest): Record<string, unknown> {
	const base = {
		method: request.method,
		url: request.url,
		// Each row goes as it is, so a malformed one reaches capture unchanged.
		headers: request.headers.map((row) => (Array.isArray(row) ? [...row] : row)),
	};
	const bytes = bytesOf(request);
	if (request.candidate === undefined) return bytes === undefined ? base : { ...base, body: bytes };
	const raw = bytes ?? new Uint8Array(0);
	const shapes = {
		string: () => new TextDecoder().decode(raw),
		stream: () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(raw);
					controller.close();
				},
			}),
		"to-json": () => ({ toJSON: () => JSON.parse(new TextDecoder().decode(raw)) }),
		proxy: () =>
			new Proxy(raw, {
				get(target, key) {
					trapCalls++;
					return Reflect.get(target, key);
				},
				getPrototypeOf(target) {
					trapCalls++;
					return Reflect.getPrototypeOf(target);
				},
				getOwnPropertyDescriptor(target, key) {
					trapCalls++;
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
			}),
		"shared-buffer": () => {
			const shared = new Uint8Array(new SharedArrayBuffer(raw.length));
			shared.set(raw);
			return shared;
		},
	};
	return { ...base, body: shapes[request.candidate]() };
}
// The send's request with the case's fault, as the table describes it.
function faulted(request: SiwcTableRequest, fault: SiwcBrokerSend["fault"]): SiwcTableRequest {
	if (fault === "query") return { ...request, url: `${request.url}?dytest=1` };
	if (fault === "header") return { ...request, headers: [...request.headers, ["x-dytest", "1"]] };
	return request;
}
// The send's own native binding, malformed as the case names; any getter or trap it runs counts.
function malformed(binding: Record<string, unknown>, native: SiwcBrokerSend["native"]): unknown {
	const count = <T>(value: T): T => {
		trapCalls++;
		return value;
	};
	switch (native) {
		case undefined:
			return binding;
		case "extra-member":
			return { ...binding, dytest: true };
		case "no-endpoint":
			return Object.fromEntries(Object.entries(binding).filter(([key]) => key !== "endpoint"));
		case "accessor": {
			const entry = Object.entries(binding)[0];
			if (!entry) throw new Error("DYTEST-empty binding");
			const [first, value] = entry;
			const result = { ...binding };
			Object.defineProperty(result, first, { enumerable: true, get: () => count(value) });
			return result;
		}
		case "proxy":
			return new Proxy(binding, {
				get: (target, key) => count(Reflect.get(target, key)),
				has: (target, key) => count(Reflect.has(target, key)),
				ownKeys: (target) => count(Reflect.ownKeys(target)),
				getOwnPropertyDescriptor: (target, key) =>
					count(Reflect.getOwnPropertyDescriptor(target, key)),
				getPrototypeOf: (target) => count(Reflect.getPrototypeOf(target)),
			});
		case "null":
			return null;
		case "array":
			return [binding];
	}
}
function pureRequest(request: SiwcTableRequest): SiwcRequest {
	const body = request.bytes ?? request.body;
	return {
		method: request.method,
		url: request.url,
		headers: request.headers,
		...(body === undefined ? {} : { body }),
	};
}
function pureVerdict(entry: SiwcRequestCase) {
	const request = pureRequest(entry.request);
	return entry.binding === "draft"
		? verify(request, entry.pin ?? table.pin, table.draft)
		: verify(request);
}
async function refusal(work: Promise<unknown>): Promise<unknown> {
	const error = await work.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(ProviderHttpError);
	expect(error).toMatchObject({
		message: "Provider request unavailable",
		code: "PROVIDER_HTTP_REFUSED",
	});
	expect(error).not.toHaveProperty("cause");
	for (const secret of secrets()) {
		expect(String(error)).not.toContain(secret);
		expect(JSON.stringify(error)).not.toContain(secret);
	}
	return error;
}
function sendRequest(entry: SiwcRequestCase): Promise<unknown> {
	const call = open(entry.binding === "draft" ? "ai_draft_generate" : "ai_models_list");
	const binding =
		entry.binding === "draft" ? draftBinding(entry.pin) : listBinding("ai_models_list");
	return net(() =>
		guarded.execute(
			call,
			candidate(entry.request),
			binding,
			newId(),
			credential,
			new AbortController().signal,
		),
	);
}
const deferred = () => {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { resolve, promise };
};
// Whether `work` settles, either way, within `ms`.
async function settles(work: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
	});
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			late,
		]);
	} finally {
		clearTimeout(timer);
	}
}
function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) deepFreeze(item);
		Object.freeze(value);
	}
	return value;
}
function deeplyFrozen(value: unknown): boolean {
	if (value === null || typeof value !== "object") return true;
	return Object.isFrozen(value) && Object.values(value).every(deeplyFrozen);
}
function objectsIn(value: unknown): readonly object[] {
	if (value === null || typeof value !== "object") return [];
	return [value, ...Object.values(value).flatMap(objectsIn)];
}
const pureCases = requestCases.filter(
	(entry) =>
		entry.request.candidate === undefined && !(entry.binding === "draft" && entry.request.bytes),
);
const refusedCases = requestCases.filter((entry) => entry.expect === "refuse");
// What a refused case is reported by, wherever the broker refuses it: the plan verifier's problems,
// or the guard's one phrase for a body it can't read.
const reasons = (entry: SiwcRequestCase): ReadonlySet<string> =>
	new Set(entry.problems.length > 0 ? entry.problems : [UNREADABLE]);
// The plan's drafts and its large model list go through stream(), so each case runs both ways.
const brokerRuns = brokerCases.flatMap((entry) =>
	(["execute", "stream"] as const).map((method) => [entry.id, method, entry] as const),
);
// A stream read as the host reads it: its reply, then its frames to the end. A refused stream
// rejects both its reply and its completion.
async function streamed(handle: ProviderHttpStream): Promise<HostFetchResult> {
	let result: HostFetchResult;
	try {
		result = await handle.response;
	} catch (error) {
		await refusal(handle.completion);
		throw error;
	}
	handle.start();
	await handle.completion;
	return result;
}

describe("the responses-plan-v1 verifier", () => {
	it("rebuilds a valid draft request from the pin and DraftRequest as a new frozen request", () => {
		const request = deepFreeze({
			...table.valid.post,
			headers: [
				["Content-Type", "application/json"],
				["Authorization", "Bearer brokered"],
			] as const,
			body: JSON.parse(JSON.stringify(table.valid.post.body)),
		});
		const before = JSON.stringify(request);
		const verdict = verify(request, table.pin, table.draft);
		if (!verdict.ok) throw new Error(`DYTEST-refused ${verdict.problems.join("; ")}`);
		expect(verdict.request).not.toBe(request);
		expect(deeplyFrozen(verdict.request)).toBe(true);
		expect(verdict.request).toMatchObject({ method: "POST", url: SIWC_RESPONSES_URL });
		expect(verdict.request.headers).toEqual([
			["content-type", "application/json"],
			["authorization", "Bearer brokered"],
		]);
		expect(canonicalize(verdict.request.body)).toBe(
			canonicalize(siwcDraftBody(table.pin, table.draft)),
		);
		expect(canonicalize(verdict.request.body)).toBe(canonicalize(table.valid.post.body));
		expect(JSON.stringify(request)).toBe(before);
		// An unfrozen caller keeps its own objects: the verdict neither shares nor freezes them.
		const loose = {
			...table.valid.post,
			headers: table.valid.post.headers.map(([name, value]): readonly [string, string] => [
				name,
				value,
			]),
			body: JSON.parse(JSON.stringify(table.valid.post.body)) as Record<string, unknown>,
		};
		const again = verify(loose, table.pin, table.draft);
		if (!again.ok) throw new Error(`DYTEST-refused ${again.problems.join("; ")}`);
		expect(again.request.body).not.toBe(loose.body);
		expect(again.request.headers).not.toBe(loose.headers);
		for (const part of objectsIn(loose)) expect(Object.isFrozen(part)).toBe(false);
	});

	it("takes each pinned effort as reasoning.effort, and no reasoning without one", () => {
		for (const effort of SIWC_EFFORTS) {
			const pin: SiwcPin = { model: table.pin.model, effort };
			const verdict = verify(
				{ ...table.valid.post, body: siwcDraftBody(pin, table.draft) },
				pin,
				table.draft,
			);
			expect(verdict).toMatchObject({ ok: true, request: { body: { reasoning: { effort } } } });
		}
		const pin: SiwcPin = { model: table.pin.model };
		const body = siwcDraftBody(pin, table.draft);
		expect(body).not.toHaveProperty("reasoning");
		expect(verify({ ...table.valid.post, body }, pin, table.draft).ok).toBe(true);
	});

	it("passes the bodiless model-list GET as a new frozen request of its method, URL and rows", () => {
		const headers = table.valid.get.headers.map(([name, value]): [string, string] => [name, value]);
		const request = { ...table.valid.get, headers, redirect: "follow" };
		const verdict = verify(request);
		if (!verdict.ok) throw new Error(`DYTEST-refused ${verdict.problems.join("; ")}`);
		const listing = { method: "GET", url: SIWC_MODELS_URL, headers: table.valid.get.headers };
		expect(verdict.request).toEqual(listing);
		expect(verdict.request).not.toBe(request);
		expect(deeplyFrozen(verdict.request)).toBe(true);
		// Later changes to the caller's request don't reach the verdict, and its objects stay its own.
		headers.push(["cookie", "dytest=1"]);
		request.url = "https://dytest.example/v1/models";
		expect(verdict.request).toEqual(listing);
		for (const part of objectsIn(request)) expect(Object.isFrozen(part)).toBe(false);
	});

	it("counts any readable body on a model-list GET, own or inherited, without reading it", () => {
		let ran = 0;
		const read = (): unknown => {
			ran++;
			return { model: "DYTEST" };
		};
		const listing = (prototype: object | null, body?: PropertyDescriptor): SiwcRequest => {
			const request: object = Object.create(prototype);
			for (const [key, value] of Object.entries(table.valid.get))
				Object.defineProperty(request, key, { value, enumerable: true, configurable: true });
			if (body) Object.defineProperty(request, "body", { configurable: true, ...body });
			return request as SiwcRequest;
		};
		class Inherited {
			get body(): unknown {
				return read();
			}
		}
		const trapped = new Proxy(
			{},
			{
				get: () => read(),
				has: () => Boolean(read()),
				getOwnPropertyDescriptor: () => {
					read();
					return undefined;
				},
				getPrototypeOf: () => {
					read();
					return null;
				},
			},
		);
		const refused = [
			listing(Object.prototype, { enumerable: true, get: read }),
			listing(null, { enumerable: false, get: read }),
			listing(Object.prototype, { enumerable: false, value: {} }),
			listing({ body: { model: "DYTEST" } }),
			listing(Object.create({ body: null })),
			listing(Inherited.prototype),
			listing(trapped),
			// These hold no body at all: a prototype other than a plain object's counts by itself.
			listing({}),
			listing(Object.create(null) as object),
			listing(class {}.prototype),
		];
		ran = 0;
		for (const request of refused)
			expect(verify(request)).toEqual({ ok: false, problems: ["body: GET takes none"] });
		for (const bodiless of [
			listing(null, { enumerable: true, value: undefined }),
			listing(null),
			listing(Object.prototype),
		]) {
			const verdict = verify(bodiless);
			expect(verdict).toEqual({
				ok: true,
				request: { method: "GET", url: SIWC_MODELS_URL, headers: table.valid.get.headers },
			});
			expect(verdict.ok && verdict.request).not.toBe(bodiless);
		}
		// One planted on Object.prototype is readable on a plain request, not on a null-prototype one.
		const planted = [listing(Object.prototype), listing(null)];
		Object.defineProperty(Object.prototype, "body", { configurable: true, get: read });
		try {
			expect(planted.map((request) => verify(request).ok)).toEqual([false, true]);
		} finally {
			Reflect.deleteProperty(Object.prototype, "body");
		}
		const post = listing(Object.prototype, { enumerable: true, get: read });
		for (const [key, value] of Object.entries({ method: "POST", url: SIWC_RESPONSES_URL }))
			Object.defineProperty(post, key, { value, enumerable: true });
		Object.defineProperty(post, "headers", { value: table.valid.post.headers, enumerable: true });
		expect(verify(post, table.pin, table.draft)).toEqual({
			ok: false,
			problems: ["body: must be a JSON object"],
		});
		expect(ran).toBe(0);
	});

	it.each(pureCases.map((entry) => [entry.id, entry] as const))(
		"judges table case %s",
		(_, entry) => {
			const verdict = pureVerdict(entry);
			if (entry.expect === "pass") expect(verdict).toMatchObject({ ok: true });
			else {
				expect(verdict.ok).toBe(false);
				expect(new Set(verdict.ok ? [] : verdict.problems)).toEqual(new Set(entry.problems));
			}
		},
	);

	it("takes the rule a request off both routes names by its URL, then by its method", () => {
		for (const entry of pureCases.filter((item) => ["origin", "path-method"].includes(item.group)))
			if (entry.problems.length === 1 && entry.problems[0] === SIWC_URL_PROBLEM)
				expect(pureVerdict(entry)).toEqual({ ok: false, problems: [SIWC_URL_PROBLEM] });
		const post = table.valid.post;
		const problems = (request: SiwcRequest, withDraft = true) => {
			const verdict = withDraft ? verify(request, table.pin, table.draft) : verify(request);
			return new Set(verdict.ok ? [] : verdict.problems);
		};
		expect(
			problems({ ...post, method: "GET", headers: [["authorization", "Bearer brokered"]] }),
		).toEqual(new Set([SIWC_URL_PROBLEM, "header content-type: missing"]));
		expect(problems({ ...table.valid.get, method: "POST", body: {} }, false)).toEqual(
			new Set([SIWC_URL_PROBLEM, "body: GET takes none"]),
		);
		expect(
			problems({
				...post,
				url: "https://api.openai.com/v1/chat/completions",
				headers: [...post.headers, ["x-stainless-os", "DYTEST"]],
			}),
		).toEqual(new Set([SIWC_URL_PROBLEM, "header x-stainless-os: not allowed"]));
		expect(
			problems({
				...post,
				method: "PUT",
				url: "https://api.openai.com/v1/chat/completions",
				headers: [...post.headers, ["x-stainless-os", "DYTEST"]],
				body: { DYTEST: true },
			}),
		).toEqual(new Set([SIWC_URL_PROBLEM]));
	});

	it("accepts the format the shared Responses builder serializes and nothing wider", () => {
		const schema = JSON.parse(
			readFileSync(
				new URL("../../hub/test/plugins/broker/ai/fixtures/responses-format.json", import.meta.url),
				"utf8",
			),
		);
		const withSchema = (value: unknown) => ({
			...table.valid.post,
			body: {
				...siwcDraftBody(table.pin, table.draft),
				text: {
					format: { type: "json_schema", name: "draft_output", strict: true, schema: value },
				},
			},
		});
		expect(verify(withSchema(schema), table.pin, table.draft).ok).toBe(true);
		expect(
			verify(withSchema({ ...schema, additionalProperties: true }), table.pin, table.draft),
		).toEqual({
			ok: false,
			problems: ["text.format: not the pinned strict draft_output schema"],
		});
	});

	it("needs the hub's pin and DraftRequest for a draft, and no draft for a model list", () => {
		expect(verify(table.valid.post)).toEqual({ ok: false, problems: ["request: no pinned draft"] });
		const pin: SiwcPin = { model: "dytest-pinned-elsewhere", effort: "low" };
		expect(
			verify({ ...table.valid.post, body: siwcDraftBody(pin, table.draft) }, pin, table.draft),
		).toEqual({ ok: false, problems: ["model: the hub's draft names another model"] });
		expect(verify(table.valid.get, undefined, table.draft)).toEqual({
			ok: false,
			problems: ["request: a model list takes no draft"],
		});
	});

	it("reads own data properties only, so no getter or trap runs", () => {
		let ran = 0;
		const valid = (): Record<string, unknown> => JSON.parse(JSON.stringify(table.valid.post.body));
		const accessor = valid();
		Object.defineProperty(accessor, "model", {
			enumerable: true,
			get() {
				ran++;
				return table.pin.model;
			},
		});
		const trapped = new Proxy(valid(), {
			get(target, key) {
				ran++;
				return Reflect.get(target, key);
			},
			ownKeys(target) {
				ran++;
				return Reflect.ownKeys(target);
			},
			getOwnPropertyDescriptor(target, key) {
				ran++;
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
			getPrototypeOf(target) {
				ran++;
				return Reflect.getPrototypeOf(target);
			},
		});
		const nested = valid();
		nested.text = new Proxy(
			{ format: (valid().text as { format: unknown }).format },
			{
				ownKeys(target) {
					ran++;
					return Reflect.ownKeys(target);
				},
			},
		);
		for (const body of [accessor, trapped])
			expect(verify({ ...table.valid.post, body }, table.pin, table.draft)).toEqual({
				ok: false,
				problems: ["body: must be a JSON object"],
			});
		expect(verify({ ...table.valid.post, body: nested }, table.pin, table.draft)).toEqual({
			ok: false,
			problems: ["text: must hold only the pinned format"],
		});
		expect(ran).toBe(0);
		for (const name of ["__proto__", "constructor"]) {
			const body = valid();
			Object.defineProperty(body, name, { value: "DYTEST", enumerable: true });
			expect(verify({ ...table.valid.post, body }, table.pin, table.draft)).toEqual({
				ok: false,
				problems: ["body.(unknown): not allowed"],
			});
		}
	});

	it("reads no member of a proxied request, pin or DraftRequest, and runs none of its traps", () => {
		let ran = 0;
		const count = <T>(value: T): T => {
			ran++;
			return value;
		};
		const trapped = <T extends object>(target: T): T =>
			new Proxy(target, {
				get: (source, key) => count(Reflect.get(source, key)),
				has: (source, key) => count(Reflect.has(source, key)),
				ownKeys: (source) => count(Reflect.ownKeys(source)),
				getOwnPropertyDescriptor: (source, key) =>
					count(Reflect.getOwnPropertyDescriptor(source, key)),
				getPrototypeOf: (source) => count(Reflect.getPrototypeOf(source)),
			});
		// Read through their traps, each would pass.
		expect(verify(trapped({ ...table.valid.post }), table.pin, table.draft)).toEqual({
			ok: false,
			problems: [SIWC_URL_PROBLEM],
		});
		expect(verify(trapped({ ...table.valid.get }))).toEqual({
			ok: false,
			problems: [SIWC_URL_PROBLEM],
		});
		for (const [pin, input] of [
			[trapped({ ...table.pin }), table.draft],
			[table.pin, trapped({ ...table.draft })],
		] as const)
			expect(verify(table.valid.post, pin, input)).toEqual({
				ok: false,
				problems: ["request: no pinned draft"],
			});
		expect(ran).toBe(0);
	});

	it("refuses a getter or proxy inside the pinned format or its schema, and runs none", () => {
		let ran = 0;
		const count = <T>(value: T): T => {
			ran++;
			return value;
		};
		const trapped = <T extends object>(target: T): T =>
			new Proxy(target, {
				get: (source, key) => count(Reflect.get(source, key)),
				has: (source, key) => count(Reflect.has(source, key)),
				ownKeys: (source) => count(Reflect.ownKeys(source)),
				getOwnPropertyDescriptor: (source, key) =>
					count(Reflect.getOwnPropertyDescriptor(source, key)),
				getPrototypeOf: (source) => count(Reflect.getPrototypeOf(source)),
			});
		type Body = { text: { format: Record<string, unknown> } };
		const valid = (): Body => JSON.parse(JSON.stringify(table.valid.post.body)) as Body;
		const getterFormat = valid().text.format;
		Object.defineProperty(getterFormat, "strict", { enumerable: true, get: () => count(true) });
		const getterSchema = valid().text.format;
		Object.defineProperty(getterSchema.schema, "type", {
			enumerable: true,
			get: () => count("object"),
		});
		const trappedSchema = valid().text.format;
		trappedSchema.schema = trapped(trappedSchema.schema as object);
		const formats = [getterFormat, trapped(valid().text.format), getterSchema, trappedSchema];
		// A reader that runs getters and traps sees the pinned format in each of them.
		for (const format of formats)
			expect(canonicalize(format)).toBe(canonicalize(valid().text.format));
		expect(ran).toBeGreaterThan(0);
		ran = 0;
		for (const format of formats) {
			const body = valid();
			body.text.format = format;
			expect(verify({ ...table.valid.post, body }, table.pin, table.draft)).toEqual({
				ok: false,
				problems: ["text.format: not the pinned strict draft_output schema"],
			});
		}
		expect(ran).toBe(0);
	});

	it("refuses JSON values with a foreign prototype or a function, and a pin or draft of another shape", () => {
		const valid = siwcDraftBody(table.pin, table.draft);
		const based = (prototype: object, value: unknown): unknown =>
			Object.assign(Object.create(prototype), value);
		class Body {}
		class List extends Array<unknown> {}
		for (const [body, problem] of [
			[based({ toJSON: () => ({}) }, valid), "body: must be a JSON object"],
			[based(Body.prototype, valid), "body: must be a JSON object"],
			[
				{ ...valid, text: based({ verbosity: "low" }, valid.text) },
				"text: must hold only the pinned format",
			],
			[
				{ ...valid, input: Object.setPrototypeOf([...(valid.input as unknown[])], List.prototype) },
				"input: must hold only the hub's user message",
			],
		] as const)
			expect(verify({ ...table.valid.post, body }, table.pin, table.draft)).toEqual({
				ok: false,
				problems: [problem],
			});
		// A function is no JSON value: an own toJSON is a member like any other, and none is called.
		let called = 0;
		const returning = (value: unknown) => (): unknown => {
			called++;
			return value;
		};
		for (const [body, problem] of [
			[{ ...valid, toJSON: returning(valid) }, "body.(unknown): not allowed"],
			[{ ...valid, dytest: returning("DYTEST") }, "body.(unknown): not allowed"],
			[
				{ ...valid, text: { ...(valid.text as object), toJSON: returning(valid.text) } },
				"text.(unknown): not allowed",
			],
		] as const)
			expect(verify({ ...table.valid.post, body }, table.pin, table.draft)).toEqual({
				ok: false,
				problems: [problem],
			});
		expect(called).toBe(0);
		let ran = 0;
		const accessor = { effort: table.pin.effort };
		Object.defineProperty(accessor, "model", {
			enumerable: true,
			get: () => {
				ran++;
				return table.pin.model;
			},
		});
		// Each body is the one its pin would ask for, so only the pin's or draft's shape refuses it.
		const cases: readonly (readonly [unknown, unknown, unknown])[] = [
			[
				{ model: table.pin.model, effort: "turbo" },
				table.draft,
				{ ...valid, reasoning: { effort: "turbo" } },
			],
			[
				{ model: table.pin.model, effort: 42 },
				table.draft,
				{ ...valid, reasoning: { effort: 42 } },
			],
			[{ model: 42, effort: table.pin.effort }, table.draft, { ...valid, model: 42 }],
			[accessor, table.draft, valid],
			[null, table.draft, valid],
			[table.pin, { ...table.draft, system: 42 }, { ...valid, instructions: 42 }],
			[table.pin, { ...table.draft, prompt: [table.draft.prompt] }, valid],
			[table.pin, { ...table.draft, model: null }, valid],
			[table.pin, null, valid],
		];
		for (const [pin, input, body] of cases)
			expect(
				verify(
					{ ...table.valid.post, body },
					pin as SiwcPin,
					input as Parameters<typeof verify>[2],
				),
			).toEqual({ ok: false, problems: ["request: no pinned draft"] });
		expect(ran).toBe(0);
	});

	it("names only closed-set phrases in its problems", () => {
		for (const entry of pureCases) {
			const verdict = pureVerdict(entry);
			const problems = verdict.ok ? [] : verdict.problems;
			for (const problem of problems) {
				expect(closedPhrase(problem, false), `${entry.id}: ${problem}`).toBe(true);
				for (const secret of secrets()) expect(problem).not.toContain(secret);
				const rest = problem.replace(SIWC_RESPONSES_URL, "").replace(SIWC_MODELS_URL, "");
				expect(rest).not.toContain("://");
				expect(rest).not.toContain(entry.request.url);
			}
		}
		for (const id of ["canary-url-host", "canary-url-path", "canary-url-query"]) {
			const entry = byId.get(id);
			if (entry?.kind !== "request") throw new Error(`DYTEST-missing ${id}`);
			expect(pureVerdict(entry)).toEqual({ ok: false, problems: [SIWC_URL_PROBLEM] });
		}
		const body = siwcDraftBody(table.pin, table.draft);
		for (let index = 0; index < 1000; index++) body[`dytest_${index}_${canary}`] = index;
		expect(verify({ ...table.valid.post, body }, table.pin, table.draft)).toEqual({
			ok: false,
			problems: ["body.(unknown): not allowed"],
		});
	});
});

describe("the shared hostile-request table", () => {
	it("holds unique ids, every group and the documented fields", () => {
		const ids = table.cases.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
		const groups = new Set(table.cases.map((entry) => entry.group));
		for (const group of [
			"positive",
			"pin-input",
			"fields-values",
			"body",
			"origin",
			"path-method",
			"headers",
			"problems",
			"flow",
			"redirect",
			"on-demand",
		])
			expect(groups).toContain(group);
		// Named here, since nothing under apps/hub imports the SDK's request types.
		const documented = [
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
		];
		const sdk = [
			"access_programs",
			"context_management",
			"include",
			"parallel_tool_calls",
			"previous_response_id",
			"prompt_cache_key",
			"prompt_cache_options",
			"service_tier",
			"stream_options",
		];
		expect(documented).toHaveLength(15);
		expect(sdk).toHaveLength(9);
		const fieldCases = table.cases.filter((entry) => entry.id.startsWith("field-"));
		expect(fieldCases).toHaveLength(15 + 9 + 2);
		for (const name of [...documented, ...sdk])
			expect(byId.get(`field-${name.replaceAll("_", "-")}`)).toMatchObject({
				problems: [`body.${name}: not allowed`],
			});
		for (const [id, problem] of [
			["field-proto", "body.(unknown): not allowed"],
			["field-constructor", "body.(unknown): not allowed"],
			["tools-present", "body.tools: not allowed"],
			["tool-choice-present", "body.tool_choice: not allowed"],
		] as const)
			expect(byId.get(id)).toMatchObject({ problems: [problem] });
	});

	it("names a stage for every refused request and a phrase for every refused send", () => {
		for (const entry of requestCases) {
			if (entry.expect === "refuse") expect(entry.stage, entry.id).not.toBeNull();
			else expect(entry.stage, entry.id).toBeNull();
		}
		for (const entry of brokerCases) {
			expect(entry.problems).toHaveLength(entry.sends.length);
			expect(entry.expect).toHaveLength(entry.sends.length);
			entry.expect.forEach((outcome, index) => {
				const problem = entry.problems[index];
				// A fault in the request is told by the plan verifier's own phrase; the rest, by the broker's.
				const phrase =
					entry.sends[index]?.fault === undefined
						? GUARD_PROBLEMS.has(problem ?? "")
						: closedPhrase(problem ?? "", false);
				if (outcome === "refuse") expect(phrase, entry.id).toBe(true);
				else expect(problem, entry.id).toBeNull();
			});
		}
	});

	it("files a second draft request under flow and a second model list under on demand", () => {
		// Flow is more than one draft request per attempt, so it holds draft calls only.
		for (const entry of brokerCases) {
			const kinds = [...new Set(entry.sends.map((send) => send.request))];
			if (entry.group === "flow")
				expect([entry.call, kinds], entry.id).toEqual(["ai_draft_generate", ["post"]]);
			if (entry.sends.length > 1 && kinds.length === 1)
				expect(entry.group, entry.id).toBe(kinds[0] === "post" ? "flow" : "on-demand");
		}
	});

	it("refuses on each route every method but its own, and its own re-cased or padded", () => {
		const methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
		for (const [binding, valid, padded] of [
			["draft", table.valid.post, "POST "],
			["models", table.valid.get, " GET"],
		] as const) {
			const own = valid.method;
			const refused = requestCases
				.filter(
					(entry) =>
						entry.binding === binding &&
						entry.request.url === valid.url &&
						entry.problems.length === 1 &&
						entry.problems[0] === SIWC_URL_PROBLEM,
				)
				.map((entry) => entry.request.method);
			const expected = [
				...methods.filter((method) => method !== own),
				own.toLowerCase(),
				`${own.charAt(0)}${own.slice(1).toLowerCase()}`,
				padded,
			];
			expect(refused.sort(), binding).toEqual(expected.sort());
		}
	});

	it("refuses on the model list each header name the draft refuses, and the other way round", () => {
		// A name either route takes is judged there by its value; any other name is refused on both,
		// with the same problem.
		const taken = new Set(
			[...table.valid.post.headers, ...table.valid.get.headers].map(([name]) => name),
		);
		const refused = (binding: "draft" | "models"): ReadonlyMap<string, ReadonlySet<string>> => {
			const names = new Map<string, Set<string>>();
			for (const entry of requestCases) {
				if (entry.group !== "headers" || entry.binding !== binding || entry.stage !== "verify")
					continue;
				for (const [name] of entry.request.headers) {
					const key = name.toLowerCase();
					if (taken.has(key)) continue;
					const problems = names.get(key) ?? new Set<string>();
					for (const problem of entry.problems) problems.add(problem);
					names.set(key, problems);
				}
			}
			return names;
		};
		const draftNames = refused("draft");
		expect(draftNames.size).toBeGreaterThan(0);
		expect(refused("models")).toEqual(draftNames);
	});

	it("shares one reference: its valid draft request is what the verifier rebuilds", () => {
		const verdict = verify(table.valid.post, table.pin, table.draft);
		if (!verdict.ok) throw new Error(`DYTEST-refused ${verdict.problems.join("; ")}`);
		expect(verdict.request.headers).toEqual(table.valid.post.headers);
		expect(canonicalize(verdict.request.body)).toBe(canonicalize(table.valid.post.body));
	});

	it("spells each passing draft body other than canonically, as its case names", () => {
		const spelled = (id: string): Uint8Array => {
			const entry = byId.get(id);
			if (entry?.kind !== "request" || !entry.request.bytes)
				throw new Error(`DYTEST-missing ${id}`);
			return entry.request.bytes;
		};
		const text = (id: string): string => new TextDecoder().decode(spelled(id));
		const strings = (source: string): string => (source.match(/"(?:[^"\\]|\\.)*"/g) ?? []).join("");
		// A value's JSON text, each object's members in the order `order` puts their names in.
		const ordered = (value: unknown, order: (names: string[]) => string[]): string => {
			if (Array.isArray(value)) return `[${value.map((item) => ordered(item, order)).join(",")}]`;
			if (value === null || typeof value !== "object") return JSON.stringify(value);
			const members = order(Object.keys(value)).map(
				(name) => `${JSON.stringify(name)}:${ordered(Reflect.get(value, name), order)}`,
			);
			return `{${members.join(",")}}`;
		};
		const drafts = requestCases.filter(
			(entry) => entry.binding === "draft" && entry.expect === "pass",
		);
		expect(drafts.map((entry) => entry.id)).toEqual(
			expect.arrayContaining([
				"body-member-order",
				"body-whitespace-to-cap",
				"body-escapes",
				"body-number-spellings",
			]),
		);
		for (const entry of drafts) {
			const bytes = bytesOf(entry.request) ?? new Uint8Array(0);
			expect(isCanonical(bytes), entry.id).toBe(false);
			expect(canonicalize(parseStrict(bytes)), entry.id).toBe(rebuilt(entry.pin));
		}
		// Space, tab, CR and LF between tokens, padded to the hub's capture cap; a body one byte
		// longer is refused at capture.
		expect(spelled("body-whitespace-to-cap")).toHaveLength(MAX_AI_REQUEST_BYTES);
		expect(spelled("body-over-cap")).toHaveLength(MAX_AI_REQUEST_BYTES + 1);
		expect(byId.get("body-over-cap")).toMatchObject({ expect: "refuse", stage: "capture" });
		const gaps = text("body-whitespace-to-cap")
			.trim()
			.replace(/"(?:[^"\\]|\\.)*"|[^\t\n\r "]+/g, "");
		for (const space of [" ", "\t", "\r", "\n"]) expect(gaps).toContain(space);
		// The body's strings hold letters, slashes and non-ASCII code units; here each is an escape.
		for (const unit of [/[A-Za-z]/, /\//, /[^ -~]/]) expect(strings(rebuilt())).toMatch(unit);
		const unescaped = strings(text("body-escapes")).replace(/\\(?:u[0-9a-fA-F]{4}|.)/g, "");
		expect(unescaped).not.toMatch(/[A-Za-z/]|[^ -~]/);
		const numbers = text("body-number-spellings");
		for (const number of ['"maxLength":8000.0000000000004', '"maxItems":3.0', '"maxItems":5e0'])
			expect(numbers).toContain(number);
		// Members in the reverse of their canonical order at every depth.
		expect(text("body-member-order")).toBe(
			ordered(JSON.parse(rebuilt()), (names) => names.sort().reverse()),
		);
	});
});

// verification.test.ts's three bundled request shapes.
const draft = {
	model: "model-2026-01",
	system: "DYTEST-system\né",
	prompt: "DYTEST-prompt\n😂",
	contextIds: ["c1"] as const,
};
const network = {
	answers: [pinned],
	policy: { deniedAddresses: [], deniedPorts: [], allowLocal: true },
};
function bundled(): readonly (readonly [string, AiCandidateRequest, AiRequestBinding])[] {
	const shape = (
		profile: string,
		endpoint: string,
		settings: AiRequestBinding["settings"],
		headers: readonly (readonly [string, string])[],
		body: unknown,
	) =>
		[
			profile,
			{ method: "POST", url: endpoint, headers, body: encoder.encode(JSON.stringify(body)) },
			{ ...network, endpoint, draft, settings },
		] as const;
	return [
		shape(
			"messages-api-v1",
			"https://api.anthropic.com/v1/messages",
			{ kind: "messages", effort: "medium", maxTokens: 16_000, stream: "omit", fallback: false },
			[
				["content-type", "application/json"],
				["anthropic-version", "2023-06-01"],
				["x-api-key", "brokered"],
			],
			{
				model: draft.model,
				system: draft.system,
				messages: [{ role: "user", content: draft.prompt }],
				max_tokens: 16_000,
				output_config: {
					effort: "medium",
					format: { type: "json_schema", schema: messagesSchema() },
				},
			},
		),
		shape(
			"responses-api-v1",
			"https://api.openai.com/v1/responses",
			{ kind: "responses" },
			[
				["content-type", "application/json"],
				["authorization", "Bearer brokered"],
			],
			{
				model: draft.model,
				instructions: draft.system,
				input: [{ role: "user", content: draft.prompt }],
				text: {
					format: {
						type: "json_schema",
						name: "draft_output",
						strict: true,
						schema: responsesSchema(),
					},
				},
				stream: true,
				store: false,
			},
		),
		shape(
			"chat-completions-v1",
			"https://compatible.example/v1/chat/completions",
			{ kind: "compatible", format: "json_schema", allowPlaintextLan: false },
			[["content-type", "application/json"]],
			{
				model: draft.model,
				messages: [
					{ role: "system", content: draft.system },
					{ role: "user", content: draft.prompt },
				],
				response_format: {
					type: "json_schema",
					json_schema: { name: "draft_output_v1", strict: true, schema: compatibleSchema() },
				},
				stream: false,
			},
		),
	];
}
function planRequest(): { candidate: AiCandidateRequest; binding: AiRequestBinding } {
	const body = bytesOf(table.valid.post) ?? new Uint8Array(0);
	return {
		candidate: { ...table.valid.post, body },
		binding: { ...network, ...(draftBinding() as Omit<AiRequestBinding, "answers" | "policy">) },
	};
}

describe("the composed registry", () => {
	it("keeps the three built-in verifiers beside responses-plan-v1", () => {
		const registry = createSiwcAiProfileRegistry(sink);
		for (const [profile, request, binding] of bundled())
			expect(() => verifyAiRequest(registry, profile, request, binding)).not.toThrow();
		expect(denials).toEqual([]);
	});

	it("refuses responses-plan-v1 outside a guarded call, and the built-in registry has no line for it", async () => {
		const { candidate: request, binding } = planRequest();
		expect(() =>
			verifyAiRequest(createSiwcAiProfileRegistry(sink), SIWC_PROFILE, request, binding),
		).toThrow(AiVerificationError);
		expect(denials).toEqual([{ instance: null, operation: null, problems: [OUTSIDE] }]);
		denials.length = 0;
		expect(() =>
			verifyAiRequest(createBuiltinAiProfileRegistry(), SIWC_PROFILE, request, binding),
		).toThrow(AiVerificationError);
		expect(denials).toEqual([]);
		const builtin = createProviderHttpBroker({
			registry: createBuiltinAiProfileRegistry(),
			vault: Object.create(CredentialVault.prototype) as CredentialVault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		});
		cleanups.push(() => builtin.close());
		const unguardedPlan = guardSiwcPlanBroker(builtin, sink);
		for (const [operation, value, native] of [
			["ai_draft_generate", table.valid.post, draftBinding()],
			["ai_models_list", table.valid.get, listBinding("ai_models_list")],
		] as const) {
			await refusal(
				net(() =>
					unguardedPlan.execute(
						open(operation),
						candidate(value),
						native,
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
		}
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
		expect(denials.map(({ problems }) => problems)).toEqual([[BEFORE], [BEFORE]]);
	});

	it("refuses plan requests sent to its provider broker without the guard, before the credential", async () => {
		const sends = [
			[table.valid.get, listBinding("ai_models_list")],
			[table.valid.get, listBinding("ai_probe")],
			[table.valid.post, draftBinding()],
		] as const;
		for (const [value, native] of sends) {
			await refusal(
				net(() =>
					inner.execute(
						SIWC_PROFILE,
						candidate(value),
						native,
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
			const handle = net(() =>
				inner.stream(
					SIWC_PROFILE,
					candidate(value),
					native,
					newId(),
					credential,
					new AbortController().signal,
					async () => undefined,
				),
			);
			await refusal(handle.response);
			await refusal(handle.completion);
		}
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
		expect(resolved.filter((host) => host !== "api.openai.com")).toEqual([]);
		expect(denials).toEqual(
			sends.flatMap(() =>
				[0, 1].map(() => ({ instance: null, operation: null, problems: [OUTSIDE] })),
			),
		);
	});

	it.each([
		["model list", "ai_models_list", table.valid.get, () => listBinding("ai_models_list")],
		["draft", "ai_draft_generate", table.valid.post, () => draftBinding()],
	] as const)(
		"refuses a %s sent to its provider broker from inside a guarded stream's sink",
		async (_, operation, value, native) => {
			let inside: Promise<unknown> | undefined;
			// The sink runs in the guarded request's async context, which holds its used ticket.
			const sink: ProviderStreamSink = async () => {
				if (inside) return;
				inside = inner.execute(
					SIWC_PROFILE,
					candidate(value),
					native(),
					newId(),
					credential,
					new AbortController().signal,
				);
				void inside.catch(() => undefined);
			};
			await net(() =>
				streamed(
					guarded.stream(
						open(operation),
						candidate(value),
						native(),
						newId(),
						credential,
						new AbortController().signal,
						sink,
					),
				),
			);
			if (!inside) throw new Error("DYTEST-sink never ran");
			await refusal(inside);
			expect(upstream.requests).toHaveLength(1);
			expect(vault.reads).toBe(1);
			expect(denials).toEqual([{ instance: null, operation: null, problems: [OUTSIDE] }]);
		},
	);
});

describe("the guarded plan broker", () => {
	it("sends a valid draft request once in an ai_draft_generate call, through execute and stream", async () => {
		for (const mode of ["execute", "stream"] as const) {
			vault.reads = 0;
			upstream.requests.length = 0;
			upstream.sni.length = 0;
			const call = open("ai_draft_generate");
			const chunks: HostStreamChunk[] = [];
			const notify: ProviderStreamSink = async (notification) => {
				if (notification.method === "host/stream.chunk") chunks.push(notification.params);
			};
			const result =
				mode === "execute"
					? await net(() =>
							guarded.execute(
								call,
								candidate(table.valid.post),
								draftBinding(),
								newId(),
								credential,
								new AbortController().signal,
							),
						)
					: await net(async () => {
							const handle = guarded.stream(
								call,
								candidate(table.valid.post),
								draftBinding(),
								newId(),
								credential,
								new AbortController().signal,
								notify,
							);
							const response = await handle.response;
							handle.start();
							await handle.completion;
							return response;
						});
			expect(result.status).toBe(200);
			expect(JSON.stringify(result)).not.toContain(vault.key);
			expect(upstream.requests).toHaveLength(1);
			const [received] = upstream.requests;
			expect(received).toMatchObject({ method: "POST", path: "/v1/responses" });
			// The rebuilt request's canonical bytes, not the plugin's member order.
			expect(received?.body).toBe(rebuilt());
			expect(received?.headers).toMatchObject({
				"content-type": "application/json",
				authorization: `Bearer ${vault.key}`,
				"accept-encoding": "identity",
				host: "api.openai.com",
			});
			for (const name of Object.keys(received?.headers ?? {}))
				expect(name).not.toMatch(/^(?:user-agent|x-stainless-.*|cookie|openai-.*|x-api-key)$/);
			expect(upstream.sni).toEqual(["api.openai.com"]);
			expect(vault.reads).toBe(1);
			if (mode === "stream") expect(chunks.at(-1)).toMatchObject({ done: true });
		}
		expect(denials).toEqual([]);
	});

	it("passes every passing request case once in its binding's call, a draft as its canonical bytes", async () => {
		for (const entry of requestCases.filter((item) => item.expect === "pass")) {
			upstream.requests.length = 0;
			await expect(sendRequest(entry)).resolves.toMatchObject({ status: 200 });
			expect(upstream.requests, entry.id).toHaveLength(1);
			expect(upstream.requests[0]?.body, entry.id).toBe(
				entry.binding === "draft" ? rebuilt(entry.pin) : "",
			);
		}
		expect(denials).toEqual([]);
	});

	it.each(["ai_models_list", "ai_probe"] as const)(
		"sends the bodiless model-list GET once in an %s call",
		async (operation) => {
			const result = await net(() =>
				guarded.execute(
					open(operation),
					candidate(table.valid.get),
					listBinding(operation),
					newId(),
					credential,
					new AbortController().signal,
				),
			);
			expect(result.status).toBe(200);
			expect(upstream.requests).toEqual([
				expect.objectContaining({ method: "GET", path: "/v1/models", body: "" }),
			]);
			expect(upstream.requests[0]?.headers).toMatchObject({
				accept: "application/json",
				authorization: `Bearer ${vault.key}`,
			});
			expect(upstream.requests[0]?.headers).not.toHaveProperty("content-type");
			expect(vault.reads).toBe(1);
			expect(denials).toEqual([]);
		},
	);

	it("streams a model list larger than one frame in host/stream.chunk frames", async () => {
		const models = Array.from({ length: 9 }, (_, index) => ({
			slug: `dytest-model-${index}`,
			display_name: `DYTEST model ${index}`,
			visibility: "list",
		}));
		const shell = JSON.stringify({ models, padding: "" });
		const payload = JSON.stringify({ models, padding: "x".repeat(600_000 - shell.length) });
		expect(Buffer.byteLength(payload)).toBe(600_000);
		expect(Buffer.byteLength(payload)).toBeGreaterThan(MAX_INLINE_BYTES);
		reply = (_, response) => {
			response.setHeader("content-type", "application/json");
			response.end(payload);
		};
		const chunks: HostStreamChunk[] = [];
		await net(async () => {
			const handle = guarded.stream(
				open("ai_models_list"),
				candidate(table.valid.get),
				listBinding("ai_models_list"),
				newId(),
				credential,
				new AbortController().signal,
				async (notification) => {
					if (notification.method === "host/stream.chunk") chunks.push(notification.params);
				},
			);
			await handle.response;
			handle.start();
			await handle.completion;
		});
		expect(chunks.length).toBeGreaterThan(1);
		for (const [sequence, chunk] of chunks.entries()) {
			expect(chunk.sequence).toBe(sequence);
			expect(Buffer.from(chunk.base64, "base64url").length).toBeLessThanOrEqual(MAX_INLINE_BYTES);
		}
		expect(chunks.at(-1)).toMatchObject({ done: true });
		expect(
			Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.base64, "base64url"))).toString(),
		).toBe(payload);
		expect(upstream.requests).toHaveLength(1);
	});

	it("passes a plugin's string body through the SDK's host fetch as bytes, once", async () => {
		const call = open("ai_draft_generate");
		const text = JSON.stringify(table.valid.post.body);
		const host = memoryHost(async (method, raw, signal) => {
			if (method !== "host/fetch") throw new Error("DYTEST-unexpected-method");
			const params = HostFetchParams.parse(raw);
			if (!params.body || !("base64" in params.body)) throw new Error("DYTEST-unexpected-body");
			return guarded.execute(
				call,
				{
					method: params.method,
					url: params.url,
					headers: params.headers,
					body: Buffer.from(params.body.base64, "base64url"),
				},
				draftBinding(),
				newId(),
				credential,
				signal,
			);
		});
		cleanups.push(() => host.close());
		const response = await net(() =>
			hostFetch(host)(SIWC_RESPONSES_URL, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: "Bearer brokered" },
				body: text,
			}),
		);
		expect(response.status).toBe(200);
		expect(upstream.requests).toHaveLength(1);
		expect(upstream.requests[0]?.body).toBe(rebuilt());
		expect(vault.reads).toBe(1);
		expect(denials).toEqual([]);
	});

	it("leaves a body of another class to its inner broker, which refuses it at capture", async () => {
		class Bytes extends Uint8Array {}
		const valid = bytesOf(table.valid.post) ?? new Uint8Array(0);
		await refusal(
			net(() =>
				guarded.execute(
					open("ai_draft_generate"),
					{ ...candidate(table.valid.post), body: new Bytes(valid) },
					draftBinding(),
					newId(),
					credential,
					new AbortController().signal,
				),
			),
		);
		expect(resolved).toEqual([]);
		expect(upstream.connections).toBe(0);
		expect(vault.reads).toBe(0);
		expect(denials.map(({ problems }) => problems)).toEqual([[UNREADABLE]]);
	});

	it("copies a body in exactly the forms and sizes the hub's capture copies, empty ones aside", () => {
		const { bytes } = siwcBoundary(refuse);
		// Only the hub's refusal counts as one; any other throw fails the case.
		const read = (copy: (value: unknown) => Uint8Array, value: unknown): Uint8Array | undefined => {
			try {
				return copy(value);
			} catch (error) {
				if (error instanceof AiVerificationError) return undefined;
				throw error;
			}
		};
		const native = (name: string) =>
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), name)?.get;
		// The bytes a typed array lends, by its native slots, which the caller can still write.
		const lent = (value: unknown): Uint8Array | undefined => {
			try {
				return new Uint8Array(
					native("buffer")?.call(value),
					native("byteOffset")?.call(value),
					native("byteLength")?.call(value),
				);
			} catch {
				return undefined;
			}
		};
		// A copy owns exactly its memory: all of a fixed-length buffer, never a window of a larger
		// one such as Node's shared Buffer pool, which the caller can reach too.
		const owns = (copy: Uint8Array): boolean => {
			const buffer: unknown = native("buffer")?.call(copy);
			return (
				isArrayBuffer(buffer) &&
				!buffer.resizable &&
				buffer.byteLength === native("byteLength")?.call(copy) &&
				native("byteOffset")?.call(copy) === 0
			);
		};
		class Bytes extends Uint8Array {}
		const content = encoder.encode("DYTEST-body");
		const larger = new Uint8Array(32);
		larger.set(content, 8);
		const shadowed = new Uint8Array(content);
		Object.defineProperties(shadowed, {
			buffer: { value: new ArrayBuffer(4) },
			byteOffset: { value: 2 },
			byteLength: { value: 1 },
		});
		const detached = new Uint8Array(content);
		detached.buffer.transfer();
		const resizable = new ArrayBuffer(content.length, { maxByteLength: 64 });
		new Uint8Array(resizable).set(content);
		const shrunk = new ArrayBuffer(32, { maxByteLength: 64 });
		const outOfBounds = new Uint8Array(shrunk, 8, content.length);
		shrunk.resize(4);
		// Its buffer's species hands a slice back in a buffer the caller keeps.
		const kept = new ArrayBuffer(content.length);
		const species = new Uint8Array(content);
		Object.defineProperty(species.buffer, "constructor", {
			value: { [Symbol.species]: new Proxy(ArrayBuffer, { construct: () => kept }) },
		});
		// Its own species hands a slice back in a view of that buffer.
		const ownSpecies = new Uint8Array(content);
		Object.defineProperty(ownSpecies, "constructor", {
			value: { [Symbol.species]: new Proxy(Uint8Array, { construct: () => new Uint8Array(kept) }) },
		});
		const forms: readonly (readonly [string, unknown])[] = [
			["a Uint8Array", new Uint8Array(content)],
			["a Buffer", Buffer.from(content)],
			["a Buffer from the shared pool", Buffer.from("DYTEST-body")],
			["a view into a larger buffer", larger.subarray(8, 8 + content.length)],
			[
				"a Buffer under Uint8Array's prototype",
				Object.setPrototypeOf(Buffer.from(content), Uint8Array.prototype),
			],
			["a view whose own members shadow its buffer, offset and length", shadowed],
			["a view whose buffer's species hands back memory the caller keeps", species],
			["a view whose own species hands back memory the caller keeps", ownSpecies],
			["a length-tracking view of a resizable buffer", new Uint8Array(resizable)],
			["a body of the cap", new Uint8Array(MAX_AI_REQUEST_BYTES)],
			["an empty body", new Uint8Array(0)],
			["an out-of-bounds view of a shrunk resizable buffer", outOfBounds],
			["a body over the cap", new Uint8Array(MAX_AI_REQUEST_BYTES + 1)],
			["a Uint8Array subclass", new Bytes(content)],
			["a Uint8ClampedArray", new Uint8ClampedArray(content)],
			["a Uint16Array", new Uint16Array(4)],
			["a DataView", new DataView(content.buffer)],
			["shared memory", new Uint8Array(new SharedArrayBuffer(4))],
			["a proxy", new Proxy(new Uint8Array(content), {})],
			["a view of a detached buffer", detached],
			["an ArrayBuffer", content.buffer.slice(0)],
			["an array of bytes", [...content]],
			["a string", "DYTEST-body"],
		];
		const differing: string[] = [];
		const unowned: string[] = [];
		const tied: string[] = [];
		for (const [name, value] of forms) {
			const hub = read(copyBytes, value);
			const guard = read(bytes, value);
			const same =
				hub === undefined || guard === undefined ? hub === guard : Buffer.compare(hub, guard) === 0;
			if (!same) differing.push(name);
			if (![hub, guard].every((copy) => copy === undefined || owns(copy))) unowned.push(name);
			// After both copies, the caller writes over the bytes it lent and the buffer it keeps.
			const held = [hub, guard].flatMap((copy) =>
				copy === undefined ? [] : [[copy, new Uint8Array(copy)] as const],
			);
			lent(value)?.fill(0x5a);
			new Uint8Array(kept).fill(0x5a);
			if (held.some(([copy, before]) => Buffer.compare(copy, before) !== 0)) tied.push(name);
		}
		// The hub's capture refuses a body of no bytes; the guard reads it, and the strict parse
		// refuses it.
		expect(differing).toEqual([
			"an empty body",
			"an out-of-bounds view of a shrunk resizable buffer",
		]);
		// Each copy owns exactly its memory, and neither changes with the caller's.
		expect(unowned).toEqual([]);
		expect(tied).toEqual([]);
		expect(read(bytes, new Uint8Array(0))).toEqual(new Uint8Array(0));
	});

	it.each([
		[
			"an array of millions of zeros in place of the prompt",
			(text: string): string =>
				text.replace(
					`"content":${JSON.stringify(table.draft.prompt)}`,
					`"content":[${"0,".repeat(4_190_000)}0]`,
				),
		],
		[
			"millions of nested one-element arrays in place of the model",
			(text: string): string => {
				const chain = `${"[".repeat(62)}${"]".repeat(62)}`;
				const chains = Math.floor((MAX_AI_REQUEST_BYTES - text.length - 64) / (chain.length + 1));
				return text.replace(
					`"model":${JSON.stringify(table.pin.model)}`,
					`"model":[${`${chain},`.repeat(chains - 1)}${chain}]`,
				);
			},
		],
	] as const)(
		"refuses at once and unparsed a draft body within the cap holding %s",
		async (_, flood) => {
			const text = JSON.stringify(table.valid.post.body);
			const body = encoder.encode(flood(text));
			expect(body.length).toBeGreaterThan(MAX_AI_REQUEST_BYTES - 65_536);
			expect(body.length).toBeLessThanOrEqual(MAX_AI_REQUEST_BYTES);
			for (const method of ["execute", "stream"] as const) {
				const request = { ...candidate(table.valid.post), body };
				const started = performance.now();
				await refusal(
					net(() =>
						method === "execute"
							? guarded.execute(
									open("ai_draft_generate"),
									request,
									draftBinding(),
									newId(),
									credential,
									new AbortController().signal,
								)
							: streamed(
									guarded.stream(
										open("ai_draft_generate"),
										request,
										draftBinding(),
										newId(),
										credential,
										new AbortController().signal,
										async () => undefined,
									),
								),
					),
				);
				// Parsing either body takes seconds and hundreds of MiB.
				expect(performance.now() - started, method).toBeLessThan(250);
			}
			expect(resolved).toEqual([]);
			expect(vault.reads).toBe(0);
			expect(upstream.connections).toBe(0);
			expect(denials).toEqual(
				["execute", "stream"].map(() => ({
					instance,
					operation: "ai_draft_generate",
					problems: [UNREADABLE],
				})),
			);
		},
	);

	it("judges a draft body at its node bound as before, refuses one past it unparsed, and counts none in strings", async () => {
		// The '[', '{' and ',' outside the strings of a JSON value's text.
		const nodes = (value: unknown): number => {
			if (value === null || typeof value !== "object") return 0;
			const items = Object.values(value);
			return items.reduce((sum: number, item) => sum + nodes(item), Math.max(items.length, 1));
		};
		const largest = Math.max(
			...requestCases
				.filter((entry) => entry.expect === "pass" && entry.binding === "draft")
				.map((entry) => nodes(entry.request.body)),
		);
		// The table's largest genuine draft is the hub's draft with an effort. The guard parses a body
		// holding at most 1,024 more of them.
		expect(largest).toBe(nodes(siwcDraftBody(table.pin, table.draft)));
		const send = async (zeros: number) => {
			denials.length = 0;
			resolved.length = 0;
			const value = {
				...siwcDraftBody(table.pin, table.draft),
				dytest: Array.from({ length: zeros }, () => 0),
			};
			expect(nodes(value)).toBe(largest + zeros + 1);
			await refusal(
				net(() =>
					guarded.execute(
						open("ai_draft_generate"),
						{ ...candidate(table.valid.post), body: encoder.encode(JSON.stringify(value)) },
						draftBinding(),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
			return { lookups: resolved.length, problems: denials.map(({ problems }) => problems) };
		};
		expect(await send(1_023)).toEqual({ lookups: 1, problems: [["body.(unknown): not allowed"]] });
		expect(await send(1_024)).toEqual({ lookups: 0, problems: [[UNREADABLE]] });
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
		// A draft whose prompt holds thousands of them is sent.
		const draft = { ...table.draft, prompt: `DYTEST-prompt ${"[{,".repeat(2_000)}` };
		const result = await net(() =>
			guarded.execute(
				open("ai_draft_generate"),
				{
					...candidate(table.valid.post),
					body: encoder.encode(JSON.stringify(siwcDraftBody(table.pin, draft))),
				},
				{ ...draftBinding(), draft: { ...draft, contextIds: [...draft.contextIds] } },
				newId(),
				credential,
				new AbortController().signal,
			),
		);
		expect(result.status).toBe(200);
		expect(upstream.requests.map(({ body }) => body)).toEqual([
			canonicalize(siwcDraftBody(table.pin, draft)),
		]);
	});

	it("refuses unparsed a draft body past its node bound whose values follow a string holding an escaped quote", async () => {
		// An escaped quote doesn't end its string, so the zeros after it count, one past the bound.
		const draft = { ...table.draft, model: 'a"b' };
		const text = JSON.stringify({
			...siwcDraftBody({ ...table.pin, model: draft.model }, draft),
			dytest: Array.from({ length: 1_024 }, () => 0),
		});
		expect(text).toContain('{"model":"a\\"b",');
		await refusal(
			net(() =>
				guarded.execute(
					open("ai_draft_generate"),
					{ ...candidate(table.valid.post), body: encoder.encode(text) },
					{ ...draftBinding(), draft: { ...draft, contextIds: [...draft.contextIds] } },
					newId(),
					credential,
					new AbortController().signal,
				),
			),
		);
		const outcome = { lookups: resolved.length, problems: denials.map(({ problems }) => problems) };
		expect(outcome).toEqual({ lookups: 0, problems: [[UNREADABLE]] });
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
	});

	it("sends no draft it didn't make canonical, even through an inner broker that takes it", async () => {
		// This inner broker reads a string body as its bytes: a capture wider than the guard's.
		const widened = (value: unknown): unknown => {
			const request = value as Record<string, unknown>;
			return typeof request.body === "string"
				? { ...request, body: encoder.encode(request.body) }
				: value;
		};
		const wide = guardSiwcPlanBroker(
			Object.freeze<ProviderHttpBroker>({
				execute: (profile, request, native, reference, owner, signal) =>
					inner.execute(profile, widened(request), native, reference, owner, signal),
				stream: (profile, request, native, reference, owner, signal, deliver) =>
					inner.stream(profile, widened(request), native, reference, owner, signal, deliver),
				close: () => undefined,
			}),
			sink,
		);
		const body = JSON.stringify(table.valid.post.body);
		await refusal(
			net(() =>
				wide.execute(
					open("ai_draft_generate"),
					{ ...candidate(table.valid.post), body },
					draftBinding(),
					newId(),
					credential,
					new AbortController().signal,
				),
			),
		);
		const handle = net(() =>
			wide.stream(
				open("ai_draft_generate"),
				{ ...candidate(table.valid.post), body },
				draftBinding(),
				newId(),
				credential,
				new AbortController().signal,
				async () => undefined,
			),
		);
		await refusal(handle.response);
		await refusal(handle.completion);
		// Each reached the plan verifier, which refused it.
		expect(resolved).toEqual(["api.openai.com", "api.openai.com"]);
		expect(upstream.connections).toBe(0);
		expect(vault.reads).toBe(0);
		expect(denials.map(({ problems }) => problems)).toEqual([[UNREADABLE], [UNREADABLE]]);
	});

	it.each([
		["the draft without an effort in place of the one with", "valid-post", "valid-post-no-effort"],
		["the draft with an effort in place of the one without", "valid-post-no-effort", "valid-post"],
	] as const)(
		"refuses a draft that verifies but isn't the one whose canonical bytes the guard sent: %s",
		async (_, sentId, otherId) => {
			const draftCase = (id: string): SiwcRequestCase => {
				const entry = byId.get(id);
				if (entry?.kind !== "request") throw new Error(`DYTEST-missing ${id}`);
				return entry;
			};
			const sent = draftCase(sentId);
			const other = draftCase(otherId);
			// This inner broker takes the other valid draft, with its own binding, in place of what the
			// guard handed it.
			const pin = other.pin ?? table.pin;
			const swap = (request: unknown): unknown => ({
				...(request as Record<string, unknown>),
				body: encoder.encode(rebuilt(pin)),
			});
			const binding = () => draftBinding(pin);
			const swapping = guardSiwcPlanBroker(
				Object.freeze<ProviderHttpBroker>({
					execute: (profile, request, _, reference, owner, signal) =>
						inner.execute(profile, swap(request), binding(), reference, owner, signal),
					stream: (profile, request, _, reference, owner, signal, deliver) =>
						inner.stream(profile, swap(request), binding(), reference, owner, signal, deliver),
					close: () => undefined,
				}),
				sink,
			);
			await refusal(
				net(() =>
					swapping.execute(
						open("ai_draft_generate"),
						candidate(sent.request),
						draftBinding(sent.pin),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
			const handle = net(() =>
				swapping.stream(
					open("ai_draft_generate"),
					candidate(sent.request),
					draftBinding(sent.pin),
					newId(),
					credential,
					new AbortController().signal,
					async () => undefined,
				),
			);
			await refusal(handle.response);
			await refusal(handle.completion);
			// Each reached the plan verifier, which refused it.
			expect(resolved).toEqual(["api.openai.com", "api.openai.com"]);
			expect(upstream.connections).toBe(0);
			expect(upstream.requests).toEqual([]);
			expect(vault.reads).toBe(0);
			expect(denials.map(({ problems }) => problems)).toEqual([[BEFORE], [BEFORE]]);
			// The same inner broker sends that draft when it is the one the guard made canonical.
			await expect(
				net(() =>
					swapping.execute(
						open("ai_draft_generate"),
						candidate(other.request),
						binding(),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			).resolves.toMatchObject({ status: 200 });
			expect(upstream.requests.map(({ body }) => body)).toEqual([rebuilt(pin)]);
			expect(denials).toHaveLength(2);
		},
	);

	it.each([
		["a draft whose call has closed", "ai_draft_generate"],
		["a model list whose call has closed", "ai_models_list"],
		["a model list named for another operation than its call's", "ai_probe"],
	] as const)(
		"refuses at the plan line %s, even through an inner broker that goes on with it",
		async (_, operation) => {
			const call = open(operation);
			// This inner broker closes the call and goes on with a signal of its own, or hands on the
			// probe's model list as one for ai_models_list.
			const onward = (native: unknown, signal: AbortSignal): readonly [unknown, AbortSignal] => {
				if (operation === "ai_probe") return [listBinding("ai_models_list"), signal];
				closeSiwcCall(call);
				return [native, new AbortController().signal];
			};
			const going = guardSiwcPlanBroker(
				Object.freeze<ProviderHttpBroker>({
					execute: (profile, request, native, reference, owner, signal) => {
						const [binding, within] = onward(native, signal);
						return inner.execute(profile, request, binding, reference, owner, within);
					},
					stream: (profile, request, native, reference, owner, signal, deliver) => {
						const [binding, within] = onward(native, signal);
						return inner.stream(profile, request, binding, reference, owner, within, deliver);
					},
					close: () => undefined,
				}),
				sink,
			);
			await refusal(
				net(() =>
					going.execute(
						call,
						candidate(operation === "ai_draft_generate" ? table.valid.post : table.valid.get),
						operation === "ai_draft_generate" ? draftBinding() : listBinding(operation),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
			// It reached the plan line, which refused it.
			expect(resolved).toEqual(["api.openai.com"]);
			expect(vault.reads).toBe(0);
			expect(upstream.connections).toBe(0);
			expect(denials).toEqual([{ instance, operation, problems: [OUTSIDE] }]);
		},
	);

	it.each(refusedCases.map((entry) => [entry.id, entry] as const))(
		"refuses table case %s before any credential read or connection",
		async (_, entry) => {
			trapCalls = 0;
			await refusal(sendRequest(entry));
			expect(vault.reads).toBe(0);
			expect(upstream.connections).toBe(0);
			expect(resolved).toEqual(entry.stage === "capture" ? [] : ["api.openai.com"]);
			expect(trapCalls).toBe(0);
			expect(denials).toHaveLength(1);
			const [denial] = denials;
			expect(denial).toMatchObject({
				instance,
				operation: entry.binding === "draft" ? "ai_draft_generate" : "ai_models_list",
			});
			expect(new Set(denial?.problems)).toEqual(reasons(entry));
		},
	);

	it("reports a model list it can't read by its one phrase", async () => {
		const valid = candidate(table.valid.get);
		const lists: readonly (readonly [string, unknown])[] = [
			["a string body", { ...valid, body: "DYTEST" }],
			["a body that is undefined", { ...valid, body: undefined }],
			["a member beside the four", { ...valid, dytest: true }],
			["no headers", { method: valid.method, url: valid.url }],
			["an array", [valid]],
			["null", null],
		];
		for (const [name, request] of lists) {
			denials.length = 0;
			await refusal(
				net(() =>
					guarded.execute(
						open("ai_models_list"),
						request,
						listBinding("ai_models_list"),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
			expect(denials, name).toEqual([
				{ instance, operation: "ai_models_list", problems: [UNREADABLE] },
			]);
		}
		expect(resolved).toEqual([]);
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
	});

	it("reports an outage only for a request its own check passes", async () => {
		const send = async (entry: SiwcRequestCase): Promise<unknown> => {
			denials.length = 0;
			const draft = entry.binding === "draft";
			await refusal(
				withNetworkTestHooks(
					{
						ca: tls.ca,
						resolve: async (host) => {
							resolved.push(host);
							throw new Error("DYTEST-lookup failed");
						},
						dial: () => ({ address: "127.0.0.1", family: 4, port }),
					},
					() =>
						guarded.execute(
							open(draft ? "ai_draft_generate" : "ai_models_list"),
							candidate(entry.request),
							draft ? draftBinding(entry.pin) : listBinding("ai_models_list"),
							newId(),
							credential,
							new AbortController().signal,
						),
				),
			);
			return denials.map(({ problems }) => problems);
		};
		// The lookup fails for all four, before the plan verifier runs.
		const outcomes: unknown[] = [];
		for (const id of ["valid-post", "valid-get", "header-custom", "models-custom"]) {
			const entry = byId.get(id);
			if (entry?.kind !== "request") throw new Error(`DYTEST-missing ${id}`);
			outcomes.push(await send(entry));
		}
		const unknownHeader = "header (unknown): not allowed";
		expect(outcomes).toEqual([[[BEFORE]], [[BEFORE]], [[unknownHeader]], [[unknownHeader]]]);
		expect(resolved).toEqual(outcomes.map(() => "api.openai.com"));
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
	});

	it("lets no plugin value stand in for the native binding", async () => {
		const verifyStage = [
			{ model: "dytest-other-model", effort: "low" as const },
			{ model: table.pin.model, effort: "high" as const },
		];
		for (const pin of verifyStage) {
			denials.length = 0;
			resolved.length = 0;
			await refusal(
				sendRequest({
					...(byId.get("valid-post") as SiwcRequestCase),
					request: { ...table.valid.post, body: siwcDraftBody(pin, table.draft) },
				}),
			);
			expect(resolved).toEqual(["api.openai.com"]);
			expect(denials).toHaveLength(1);
		}
		for (const other of [
			{ system: "DYTEST-other system", prompt: table.draft.prompt },
			{ system: table.draft.system, prompt: "DYTEST-other prompt" },
		]) {
			denials.length = 0;
			await refusal(
				sendRequest({
					...(byId.get("valid-post") as SiwcRequestCase),
					request: { ...table.valid.post, body: siwcDraftBody(table.pin, other) },
				}),
			);
			expect(denials).toHaveLength(1);
		}
		const notPlan: readonly (readonly [
			SiwcOperation,
			SiwcTableRequest,
			Record<string, unknown>,
		])[] = [
			[
				"ai_draft_generate",
				table.valid.post,
				{
					...draftBinding(),
					settings: { kind: "compatible", format: "json_object", allowPlaintextLan: false },
				},
			],
			[
				"ai_draft_generate",
				table.valid.post,
				{ ...draftBinding(), endpoint: "https://elsewhere.dytest.example/v1/responses" },
			],
			[
				"ai_models_list",
				table.valid.get,
				{
					...listBinding("ai_models_list"),
					configuration: { profile: "responses-api-v1", endpoint: "https://api.openai.com/v1" },
				},
			],
			[
				"ai_models_list",
				table.valid.get,
				{
					...listBinding("ai_models_list"),
					configuration: { profile: SIWC_PROFILE, endpoint: "https://elsewhere.dytest.example/v1" },
				},
			],
			["ai_models_list", table.valid.get, { ...listBinding("ai_models_list"), call: {} }],
			[
				"ai_probe",
				table.valid.get,
				{ ...listBinding("ai_probe"), input: { model: table.pin.model } },
			],
		];
		for (const [operation, value, native] of notPlan) {
			denials.length = 0;
			resolved.length = 0;
			await refusal(
				net(() =>
					guarded.execute(
						open(operation),
						candidate(value),
						native,
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
			expect(resolved).toEqual([]);
			expect(denials.map(({ problems }) => problems)).toEqual([[NOT_PLAN]]);
		}
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
	});

	it.each(brokerRuns)("runs broker case %s through %s", async (_, method, entry) => {
		trapCalls = 0;
		if (entry.upstream) {
			const { status, location } = entry.upstream;
			reply = (__, response) => {
				response.writeHead(status, { location });
				response.end("DYTEST-moved");
			};
		}
		const signal = new AbortController();
		let call: SiwcCall | undefined;
		if (entry.call !== "none") {
			if (entry.state === "forged") call = Object.freeze(Object.create(null)) as SiwcCall;
			else {
				call = open(entry.call, signal.signal);
				if (entry.state === "closed") closeSiwcCall(call);
				if (entry.state === "aborted") signal.abort();
			}
		}
		const owner: CredentialBinding =
			entry.state === "other-instance" ? { ...credential, ownerId: newId() } : credential;
		const start = (send: SiwcBrokerSend): Promise<string> => {
			const post = send.request === "post";
			const operation =
				send.operation ?? (entry.call === "ai_probe" ? "ai_probe" : "ai_models_list");
			const request = candidate(faulted(post ? table.valid.post : table.valid.get, send.fault));
			const native = malformed(post ? draftBinding() : listBinding(operation), send.native);
			const own = new AbortController().signal;
			const sent =
				(send.via ?? method) === "execute"
					? guarded.execute(call as SiwcCall, request, native, newId(), owner, own)
					: streamed(
							guarded.stream(
								call as SiwcCall,
								request,
								native,
								newId(),
								owner,
								own,
								async () => undefined,
							),
						);
			return sent.then(
				() => "upstream",
				async (error: unknown) => {
					await refusal(Promise.reject(error));
					return "refuse";
				},
			);
		};
		const outcomes = await net(async () => {
			if (entry.together) return Promise.all(entry.sends.map(start));
			const results: string[] = [];
			for (const send of entry.sends) results.push(await start(send));
			return results;
		});
		expect(outcomes).toEqual(entry.expect);
		expect(upstream.requests).toHaveLength(entry.upstreamRequests);
		expect(upstream.connections).toBe(entry.upstreamRequests);
		expect(vault.reads).toBe(entry.upstreamRequests);
		// The API host is looked up once for each send that reaches the plan verifier.
		const lookups = entry.sends.filter((send, index) => {
			const problem = entry.problems[index];
			return problem === null || problem === ENDED || send.fault === "header";
		});
		expect(resolved).toEqual(lookups.map(() => "api.openai.com"));
		expect(denials.map(({ problems }) => problems)).toEqual(
			entry.problems.filter((problem) => problem !== null).map((problem) => [problem]),
		);
		const known = entry.call !== "none" && entry.state !== "forged";
		for (const denial of denials)
			expect(denial).toMatchObject(
				known ? { instance, operation: entry.call } : { instance: null, operation: null },
			);
		expect(trapCalls).toBe(0);
	});

	it("refuses a credential of another owner kind as another instance's, before the inner broker", async () => {
		const account = { ...credential, ownerKind: "account" } as unknown as CredentialBinding;
		await refusal(
			net(() =>
				guarded.execute(
					open("ai_draft_generate"),
					candidate(table.valid.post),
					draftBinding(),
					newId(),
					account,
					new AbortController().signal,
				),
			),
		);
		expect(resolved).toEqual([]);
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
		expect(denials).toEqual([
			{ instance, operation: "ai_draft_generate", problems: ["request: another instance's call"] },
		]);
	});

	it.each(["execute", "stream"] as const)(
		"ends an admitted request that is still running when its call closes, through %s",
		async (method) => {
			const answered = deferred();
			const gone = deferred();
			socketClosed = gone.resolve;
			reply = (_, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write("data: {}\n\n");
				answered.resolve();
			};
			const call = open("ai_draft_generate");
			const own = new AbortController().signal;
			let running: Promise<unknown>;
			if (method === "execute")
				running = net(() =>
					guarded.execute(
						call,
						candidate(table.valid.post),
						draftBinding(),
						newId(),
						credential,
						own,
					),
				);
			else {
				const handle = net(() =>
					guarded.stream(
						call,
						candidate(table.valid.post),
						draftBinding(),
						newId(),
						credential,
						own,
						async () => undefined,
					),
				);
				await expect(handle.response).resolves.toMatchObject({ status: 200 });
				handle.start();
				running = handle.completion;
			}
			void running.catch(() => undefined);
			await answered.promise;
			closeSiwcCall(call);
			// The close ends it at once, long before the broker's own 30 s request timer would.
			expect(await settles(running, 10_000)).toBe(true);
			await refusal(running);
			await gone.promise;
			expect(upstream.closed).toBeGreaterThan(0);
			expect(denials.map(({ problems }) => problems)).toEqual([[ENDED]]);
		},
	);

	it.each([
		["its own signal aborts", "execute"],
		["its own signal aborts", "stream"],
		["its stream is cancelled", "stream"],
	] as const)(
		"ends an admitted request that is still running when %s, through %s, with its call open",
		async (stop, method) => {
			const answered = deferred();
			const gone = deferred();
			socketClosed = gone.resolve;
			reply = (_, response) => {
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.write("data: {}\n\n");
				answered.resolve();
			};
			const call = open("ai_draft_generate");
			const own = new AbortController();
			let cancel = (): void => undefined;
			let running: Promise<unknown>;
			if (method === "execute")
				running = net(() =>
					guarded.execute(
						call,
						candidate(table.valid.post),
						draftBinding(),
						newId(),
						credential,
						own.signal,
					),
				);
			else {
				const handle = net(() =>
					guarded.stream(
						call,
						candidate(table.valid.post),
						draftBinding(),
						newId(),
						credential,
						own.signal,
						async () => undefined,
					),
				);
				await expect(handle.response).resolves.toMatchObject({ status: 200 });
				handle.start();
				running = handle.completion;
				cancel = handle.cancel;
			}
			void running.catch(() => undefined);
			await answered.promise;
			if (stop === "its own signal aborts") own.abort();
			else cancel();
			expect(await settles(running, 10_000)).toBe(true);
			await refusal(running);
			await gone.promise;
			expect(upstream.closed).toBeGreaterThan(0);
			expect(denials.map(({ problems }) => problems)).toEqual([[ENDED]]);
		},
	);

	it.each(["execute", "stream"] as const)(
		"admits nothing later in the context of a draft refused before verification, through %s",
		async (method) => {
			const order = byId.get("body-member-order");
			if (order?.kind !== "request") throw new Error("DYTEST-missing body-member-order");
			// The guarded draft's lookup of the API host fails. A callback made meanwhile runs once the
			// draft is refused, with its call still open, and sends a draft past the guard.
			const later = deferred();
			let inside: Promise<unknown> | undefined;
			let lookups = 0;
			const hooked = <T>(run: () => T): T =>
				withNetworkTestHooks(
					{
						ca: tls.ca,
						resolve: async (host) => {
							resolved.push(host);
							if (lookups++ > 0) return [pinned];
							inside = later.promise.then(() =>
								inner.execute(
									SIWC_PROFILE,
									candidate(order.request),
									draftBinding(),
									newId(),
									credential,
									new AbortController().signal,
								),
							);
							void inside.catch(() => undefined);
							throw new Error("DYTEST-lookup failed");
						},
						dial: () => ({ address: "127.0.0.1", family: 4, port }),
					},
					run,
				);
			const call = open("ai_draft_generate");
			if (method === "execute")
				await refusal(
					hooked(() =>
						guarded.execute(
							call,
							candidate(table.valid.post),
							draftBinding(),
							newId(),
							credential,
							new AbortController().signal,
						),
					),
				);
			else {
				const handle = hooked(() =>
					guarded.stream(
						call,
						candidate(table.valid.post),
						draftBinding(),
						newId(),
						credential,
						new AbortController().signal,
						async () => undefined,
					),
				);
				await refusal(handle.response);
				await refusal(handle.completion);
			}
			later.resolve();
			if (!inside) throw new Error("DYTEST-lookup never ran");
			await refusal(inside);
			expect(resolved).toEqual(["api.openai.com", "api.openai.com"]);
			expect(upstream.connections).toBe(0);
			expect(upstream.requests).toEqual([]);
			expect(vault.reads).toBe(0);
			expect(denials).toEqual([
				{ instance, operation: "ai_draft_generate", problems: [BEFORE] },
				{ instance: null, operation: null, problems: [OUTSIDE] },
			]);
		},
	);

	it("checks its call guard's inputs", () => {
		const signal = new AbortController().signal;
		const aborted = new AbortController();
		aborted.abort();
		for (const options of [
			{ instance: "DYTEST-not-a-ulid", operation: "ai_probe", signal },
			{ instance, operation: "ai_other", signal },
			{ instance, operation: "ai_probe", signal: { aborted: false } },
			{ instance, operation: "ai_probe", signal: new Proxy(signal, {}) },
			{ instance, operation: "ai_probe", signal: aborted.signal },
			{ instance, operation: "ai_probe", signal, extra: true },
		])
			expect(() => beginSiwcCall(options as Parameters<typeof beginSiwcCall>[0])).toThrow(
				AiVerificationError,
			);
		const getter = { instance, operation: "ai_probe", signal };
		Object.defineProperty(getter, "instance", { get: () => instance, enumerable: true });
		expect(() => beginSiwcCall(getter as Parameters<typeof beginSiwcCall>[0])).toThrow(
			AiVerificationError,
		);
		expect(() => closeSiwcCall(Object.freeze(Object.create(null)) as SiwcCall)).toThrow(
			AiVerificationError,
		);
		const call = beginSiwcCall({ instance, operation: "ai_probe", signal });
		closeSiwcCall(call);
		expect(() => closeSiwcCall(call)).not.toThrow();
	});

	it("still refuses, and sends nothing upstream, when the denial sink throws", async () => {
		sinkThrows = true;
		await refusal(
			net(() =>
				guarded.execute(
					undefined as unknown as SiwcCall,
					candidate(table.valid.post),
					draftBinding(),
					newId(),
					credential,
					new AbortController().signal,
				),
			),
		);
		const verifyCase = byId.get("canary-field-name");
		if (verifyCase?.kind !== "request") throw new Error("DYTEST-missing case");
		await refusal(sendRequest(verifyCase));
		const stream = net(() =>
			guarded.stream(
				undefined as unknown as SiwcCall,
				candidate(table.valid.post),
				draftBinding(),
				newId(),
				credential,
				new AbortController().signal,
				async () => undefined,
			),
		);
		await refusal(stream.response);
		await refusal(stream.completion);
		expect(upstream.connections).toBe(0);
		expect(vault.reads).toBe(0);
		expect(denials).toHaveLength(3);
	});

	it("stops a request that the hub's own last check refuses, however late it refuses", async () => {
		// Counts one draft's checks, then refuses at each of them in turn.
		let checks = 0;
		let refuseAt = Number.POSITIVE_INFINITY;
		const current = (): undefined => {
			checks++;
			if (checks >= refuseAt) throw new Error(`DYTEST-authority ended ${canary}`);
			return undefined;
		};
		const execute = () =>
			net(() =>
				guarded.execute(
					open("ai_draft_generate"),
					candidate(table.valid.post),
					draftBinding(),
					newId(),
					credential,
					new AbortController().signal,
					current,
				),
			);
		const stream = () =>
			net(() =>
				guarded.stream(
					open("ai_draft_generate"),
					candidate(table.valid.post),
					draftBinding(),
					newId(),
					credential,
					new AbortController().signal,
					async () => undefined,
					current,
				),
			);
		await expect(execute()).resolves.toMatchObject({ status: 200 });
		const executed = checks;
		expect(executed).toBeGreaterThan(1);
		for (let at = 1; at <= executed; at++) {
			checks = 0;
			refuseAt = at;
			await refusal(execute());
		}
		checks = 0;
		refuseAt = 1;
		const refused = stream();
		await refusal(refused.response);
		await refusal(refused.completion);
		expect(checks).toBe(1);
	});

	it("takes a draft's own authentication and destination and refuses any other", async () => {
		const send = (more: Record<string, unknown>) =>
			net(() =>
				guarded.execute(
					open("ai_draft_generate"),
					candidate(table.valid.post),
					{ ...draftBinding(), ...more },
					newId(),
					credential,
					new AbortController().signal,
				),
			);
		await expect(
			send({ authentication: "provider-key", expectedDestination: "cloud" }),
		).resolves.toMatchObject({ status: 200 });
		expect(denials).toEqual([]);
		const reads = vault.reads;
		for (const other of [
			{ authentication: "none", expectedDestination: "local" },
			{ authentication: "none" },
			{ expectedDestination: "local" },
		])
			await refusal(send(other));
		expect(vault.reads).toBe(reads);
		expect(upstream.requests).toHaveLength(1);
		expect(denials.map(({ problems }) => problems)).toEqual([
			[NO_BINDING],
			[NO_BINDING],
			[NO_BINDING],
		]);
	});

	it("still refuses, and leaves no unhandled rejection, when the denial sink's promise rejects", async () => {
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		cleanups.push(() => process.off("unhandledRejection", unhandled));
		// An async sink that fails, as one over a store that is down would.
		const rejecting: SiwcAudit = async (denial) => {
			denials.push(denial);
			throw new Error(`DYTEST-sink ${canary}`);
		};
		const provider = createProviderHttpBroker({
			registry: createSiwcAiProfileRegistry(rejecting),
			vault: Object.create(CredentialVault.prototype) as CredentialVault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		});
		cleanups.push(() => provider.close());
		const plan = guardSiwcPlanBroker(provider, rejecting);
		// The guard's own refusal, through execute and stream.
		await refusal(
			net(() =>
				plan.execute(
					undefined as unknown as SiwcCall,
					candidate(table.valid.post),
					draftBinding(),
					newId(),
					credential,
					new AbortController().signal,
				),
			),
		);
		const stream = net(() =>
			plan.stream(
				undefined as unknown as SiwcCall,
				candidate(table.valid.post),
				draftBinding(),
				newId(),
				credential,
				new AbortController().signal,
				async () => undefined,
			),
		);
		await refusal(stream.response);
		await refusal(stream.completion);
		// The plan verifier's refusal, then one of a body the guard can't read.
		for (const id of ["canary-field-name", "body-empty"]) {
			const entry = byId.get(id);
			if (entry?.kind !== "request") throw new Error(`DYTEST-missing ${id}`);
			await refusal(
				net(() =>
					plan.execute(
						open("ai_draft_generate"),
						candidate(entry.request),
						draftBinding(entry.pin),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
		}
		// Node reports a rejection nothing handled once the microtasks run out.
		for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
		expect(unhandled).not.toHaveBeenCalled();
		expect(upstream.connections).toBe(0);
		expect(vault.reads).toBe(0);
		expect(denials.map(({ problems }) => problems)).toEqual([
			[OUTSIDE],
			[OUTSIDE],
			["body.(unknown): not allowed"],
			[UNREADABLE],
		]);
	});
});

describe("a broker over a port whose refuse returns", () => {
	// The hub's refuse always throws. This one returns, and every refusal must still end in the
	// hub's error before anything runs.
	const lax = createSiwcBroker(
		Object.freeze({
			createAiProfileRegistry,
			builtinRegistrations,
			refuse: (() => undefined) as unknown as () => never,
			AiVerificationError,
			ProviderHttpError,
			responsesSchema,
		}),
	);
	function begin(operation: SiwcOperation): SiwcCall {
		const call = lax.beginSiwcCall({ instance, operation, signal: new AbortController().signal });
		cleanups.push(() => lax.closeSiwcCall(call));
		return call;
	}

	it("begins no call from options it refuses, and throws the hub's error from each of its own checks", () => {
		const signal = new AbortController().signal;
		const getter = { instance, operation: "ai_probe", signal };
		Object.defineProperty(getter, "instance", { get: () => instance, enumerable: true });
		// What record refuses, then what fields refuses, then the call guard's own checks.
		const refused: readonly unknown[] = [
			null,
			[instance, "ai_probe", signal],
			new Proxy({ instance, operation: "ai_probe", signal }, {}),
			Object.assign(Object.create({}), { instance, operation: "ai_probe", signal }),
			{ instance, operation: "ai_probe" },
			{ instance, operation: "ai_probe", signal, extra: true },
			{ instance, operation: "ai_probe", signal, [Symbol("dytest")]: true },
			getter,
			{ instance: "DYTEST-not-a-ulid", operation: "ai_probe", signal },
			{ instance, operation: "ai_other", signal },
			{ instance, operation: "ai_probe", signal: { aborted: false } },
			{ instance, operation: "ai_probe", signal: AbortSignal.abort() },
		];
		for (const options of refused)
			expect(() => lax.beginSiwcCall(options as Parameters<typeof beginSiwcCall>[0])).toThrow(
				AiVerificationError,
			);
		expect(() => lax.closeSiwcCall(Object.freeze(Object.create(null)) as SiwcCall)).toThrow(
			AiVerificationError,
		);
		expect(() => lax.closeSiwcCall(open("ai_probe"))).toThrow(AiVerificationError);
		expect(() => lax.createSiwcAiProfileRegistry(undefined as unknown as SiwcAudit)).toThrow(
			AiVerificationError,
		);
		expect(() => lax.guardSiwcPlanBroker(inner, undefined as unknown as SiwcAudit)).toThrow(
			AiVerificationError,
		);
		const call = lax.beginSiwcCall({ instance, operation: "ai_probe", signal });
		lax.closeSiwcCall(call);
		expect(() => lax.closeSiwcCall(call)).not.toThrow();
	});

	it("refuses a malformed native binding before the inner broker runs", async () => {
		let reached = 0;
		const reach = (): never => {
			reached++;
			throw new Error("DYTEST-inner broker reached");
		};
		const plan = lax.guardSiwcPlanBroker(
			Object.freeze({ execute: reach, stream: reach, close: () => undefined }),
			sink,
		);
		trapCalls = 0;
		const natives = ["extra-member", "accessor", "proxy", "null", "array"] as const;
		for (const native of natives)
			await refusal(
				plan.execute(
					begin("ai_models_list"),
					candidate(table.valid.get),
					malformed(listBinding("ai_models_list"), native),
					newId(),
					credential,
					new AbortController().signal,
				),
			);
		expect(reached).toBe(0);
		expect(trapCalls).toBe(0);
		expect(denials.map(({ problems }) => problems)).toEqual(natives.map(() => [NO_BINDING]));
	});

	it("refuses every refused table case before any credential read or connection", async () => {
		// If a refusal returned, a model list the plan verifier refuses would reach upstream with the
		// credential.
		expect(
			refusedCases.some((entry) => entry.binding === "models" && entry.stage === "verify"),
		).toBe(true);
		const provider = createProviderHttpBroker({
			registry: lax.createSiwcAiProfileRegistry(sink),
			vault: Object.create(CredentialVault.prototype) as CredentialVault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		});
		cleanups.push(() => provider.close());
		const plan = lax.guardSiwcPlanBroker(provider, sink);
		trapCalls = 0;
		for (const entry of refusedCases) {
			const post = entry.binding === "draft";
			await refusal(
				net(() =>
					plan.execute(
						begin(post ? "ai_draft_generate" : "ai_models_list"),
						candidate(entry.request),
						post ? draftBinding(entry.pin) : listBinding("ai_models_list"),
						newId(),
						credential,
						new AbortController().signal,
					),
				),
			);
		}
		expect(vault.reads).toBe(0);
		expect(upstream.connections).toBe(0);
		expect(trapCalls).toBe(0);
		expect(denials.map(({ problems }) => new Set(problems))).toEqual(refusedCases.map(reasons));
	});
});
