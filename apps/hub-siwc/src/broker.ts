import { AsyncLocalStorage } from "node:async_hooks";
import { isPromise } from "node:util/types";
import type { DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import type { HostFetchResult } from "@draftyak/protocol/host-channel";
import { canonicalize, parseStrict } from "@draftyak/protocol/jcs";
import { Ulid } from "@draftyak/protocol/scalars";
import type {
	CredentialBinding,
	ProviderHttpBroker,
	ProviderHttpError,
	ProviderHttpStream,
	ProviderStreamSink,
} from "../../hub/src/index.ts";
import type {
	AiMetadataVerifierInput,
	AiProfileRegistration,
	AiProfileRegistry,
	AiVerificationError,
	AiVerifierInput,
	createAiProfileRegistry,
} from "../../hub/src/plugins/broker/ai/index.ts";
import type { ProviderNativeCurrentnessFence } from "../../hub/src/plugins/broker/provider-http.ts";
import { siwcBoundary } from "./boundary.ts";
import {
	createSiwcVerifier,
	SIWC_PROFILE,
	SIWC_RESPONSES_URL,
	type SiwcPin,
	type SiwcRequest,
	type SiwcVerifier,
} from "./verifier.ts";

// The ChatGPT-plan profile is on demand: the broker admits its requests only inside a hub call to
// the instance, and refuses every other one before capture, DNS and the credential lease.

export type SiwcOperation = "ai_describe" | "ai_models_list" | "ai_probe" | "ai_draft_generate";
declare const siwcCall: unique symbol;
/** A native call guard, not a principal, credential or authorization grant. */
export interface SiwcCall {
	readonly [siwcCall]: true;
}
export interface SiwcDenial {
	readonly instance: string | null;
	readonly operation: SiwcOperation | null;
	readonly problems: readonly string[];
}
export type SiwcAudit = (denial: SiwcDenial) => void;
export interface SiwcPlanBroker {
	execute(
		call: SiwcCall,
		candidate: unknown,
		binding: unknown,
		reference: string,
		credential: CredentialBinding,
		signal: AbortSignal,
		assertNativeCurrent?: ProviderNativeCurrentnessFence,
	): Promise<HostFetchResult>;
	stream(
		call: SiwcCall,
		candidate: unknown,
		binding: unknown,
		reference: string,
		credential: CredentialBinding,
		signal: AbortSignal,
		sink: ProviderStreamSink,
		assertNativeCurrent?: ProviderNativeCurrentnessFence,
	): ProviderHttpStream;
}

/**
 * The hub's runtime pieces the broker uses, handed in by the composition: src imports the hub as
 * types only.
 */
export interface SiwcBrokerHub {
	readonly createAiProfileRegistry: typeof createAiProfileRegistry;
	readonly builtinRegistrations: readonly AiProfileRegistration[];
	readonly refuse: () => never;
	readonly AiVerificationError: typeof AiVerificationError;
	readonly ProviderHttpError: typeof ProviderHttpError;
	readonly responsesSchema: () => Record<string, unknown>;
}
export interface SiwcBroker {
	readonly verify: SiwcVerifier["verify"];
	readonly siwcDraftBody: SiwcVerifier["siwcDraftBody"];
	readonly beginSiwcCall: (options: {
		readonly instance: string;
		readonly operation: SiwcOperation;
		readonly signal: AbortSignal;
	}) => SiwcCall;
	/** Idempotent. It also ends a request the call admitted that is still running. */
	readonly closeSiwcCall: (call: SiwcCall) => void;
	/** The registry the broker needs: the built-in verifiers plus the plan's line. */
	readonly createSiwcAiProfileRegistry: (audit: SiwcAudit) => AiProfileRegistry;
	/**
	 * Wraps the merged provider broker for the plan profile. It admits one draft POST per
	 * ai_draft_generate call and at most one model-list GET per ai_models_list or ai_probe call; any
	 * other request is refused and audited before the inner broker runs. A draft leaves only as the
	 * canonical bytes of the request verify() rebuilt.
	 */
	readonly guardSiwcPlanBroker: (broker: ProviderHttpBroker, audit: SiwcAudit) => SiwcPlanBroker;
}

const OUTSIDE = "request: outside a hub call";
const OTHER_INSTANCE = "request: another instance's call";
const IN_DESCRIBE = "request: not allowed in ai_describe";
const NO_BINDING = "request: no native binding";
const DRAFT_OUTSIDE = "request: a draft outside ai_draft_generate";
const LIST_OUTSIDE = "request: a model list outside ai_models_list or ai_probe";
const OTHER_OPERATION = "request: the model list names another operation";
const NOT_PLAN = "request: not a plan binding";
const SPENT = "request: the call's one request is spent";
const UNREADABLE = "request: can't be read";
const BEFORE = "request: refused before verification";
const ENDED = "request: ended after verification";
/** Reports on a request the guard let through, which the inner broker or the network then ended. */
export const SIWC_OUTAGES: readonly string[] = Object.freeze([BEFORE, ENDED]);
const OPERATIONS: readonly unknown[] = [
	"ai_describe",
	"ai_models_list",
	"ai_probe",
	"ai_draft_generate",
];
const MODELS_ORIGIN = "https://api.openai.com/v1";

interface CallState {
	readonly instance: string;
	readonly operation: SiwcOperation;
	readonly controller: AbortController;
	readonly signal: AbortSignal;
	remaining: number;
	closed: boolean;
}
interface Ticket {
	readonly state: CallState;
	readonly kind: "draft" | "models";
	readonly operation: unknown;
	/** Why the guard's own check says no; undefined while it has found nothing wrong. */
	problems: readonly string[] | undefined;
	/** The canonical body the guard handed the inner broker in place of the plugin's bytes. */
	sent: string | undefined;
	ran: boolean;
	verified: boolean;
	audited: boolean;
}
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const promiseThen = Promise.prototype.then;
const encoder = new TextEncoder();
// A draft body is parsed only if it holds at most this many more '[', '{' and ',' outside its
// strings than the hub's draft: room for the plan verifier to name what a body adds, such as a tool
// that repeats the schema.
const DRAFT_NODE_MARGIN = 1_024;

// The '[', '{' and ',' a JSON text holds outside its strings, counted until they pass `limit`: they
// bound how many values a parse of the text builds, whatever its size.
function nodes(text: Uint8Array, limit = Number.POSITIVE_INFINITY): number {
	let count = 0;
	let quoted = false;
	for (let index = 0; index < text.length && count <= limit; index++) {
		const byte = text[index];
		if (quoted) {
			if (byte === 0x5c) index++;
			else if (byte === 0x22) quoted = false;
		} else if (byte === 0x22) quoted = true;
		else if (byte === 0x5b || byte === 0x7b || byte === 0x2c) count++;
	}
	return count;
}

function isAborted(signal: AbortSignal): boolean {
	return aborted?.call(signal) !== false;
}
function live(state: CallState): boolean {
	return !state.closed && !isAborted(state.signal);
}
function pinOf(model: unknown, effort: unknown): SiwcPin {
	return (effort === undefined ? { model } : { model, effort }) as SiwcPin;
}

function send(audit: SiwcAudit, state: CallState | undefined, problems: readonly string[]): void {
	try {
		const result: unknown = audit(
			Object.freeze({
				instance: state?.instance ?? null,
				operation: state?.operation ?? null,
				problems: Object.freeze([...problems]),
			}),
		);
		// An async sink fails by rejecting; that is observed here, without reading its then.
		if (isPromise(result)) promiseThen.call(result, undefined, () => undefined);
	} catch {
		// A failing sink cannot turn a refusal into a pass.
	}
}

type Shape =
	| { readonly kind: "draft"; readonly native: Record<string, unknown> }
	| { readonly kind: "models"; readonly native: Record<string, unknown> };

/**
 * The plan profile's broker over the hub's pieces. Each broker keeps its own calls, so a call
 * begun on one is outside every other broker's registry and guard.
 */
export function createSiwcBroker(hub: SiwcBrokerHub): SiwcBroker {
	const hubRefuse = hub.refuse;
	const VerificationError = hub.AiVerificationError;
	const createRegistry = hub.createAiProfileRegistry;
	const builtinRegistrations = hub.builtinRegistrations;
	const HttpError = hub.ProviderHttpError;
	// A port refuse that returns still refuses: the broker then throws the hub's error itself.
	function refuse(): never {
		hubRefuse();
		throw new VerificationError();
	}
	const { bytes, exactBody, fields, record } = siwcBoundary(refuse);
	const { siwcDraftBody, verify } = createSiwcVerifier(hub.responsesSchema);
	// The hub's draft holds the most of them with an effort, and any spelling of a draft holds as
	// many: whitespace, member order, escapes and number forms add none outside strings.
	const maxDraftNodes =
		nodes(
			encoder.encode(
				canonicalize(siwcDraftBody({ model: "", effort: "none" }, { system: "", prompt: "" })),
			),
		) + DRAFT_NODE_MARGIN;
	const calls = new WeakMap<object, CallState>();
	const tickets = new AsyncLocalStorage<Ticket>();

	function stateOf(call: unknown): CallState | undefined {
		return call !== null && typeof call === "object" ? calls.get(call) : undefined;
	}

	function beginSiwcCall(options: {
		readonly instance: string;
		readonly operation: SiwcOperation;
		readonly signal: AbortSignal;
	}): SiwcCall {
		try {
			const value = fields(options, ["instance", "operation", "signal"]);
			if (!Ulid.safeParse(value.instance).success || !OPERATIONS.includes(value.operation))
				refuse();
			if (typeof aborted?.call(value.signal) !== "boolean") refuse();
			const original = value.signal as AbortSignal;
			if (isAborted(original)) refuse();
			const controller = new AbortController();
			const operation = value.operation as SiwcOperation;
			const state: CallState = {
				instance: value.instance as string,
				operation,
				controller,
				signal: AbortSignal.any([original, controller.signal]),
				remaining: operation === "ai_describe" ? 0 : 1,
				closed: false,
			};
			const handle = Object.freeze(Object.create(null)) as SiwcCall;
			calls.set(handle, state);
			return handle;
		} catch {
			return refuse();
		}
	}

	function closeSiwcCall(call: SiwcCall): void {
		const state = stateOf(call);
		if (!state) refuse();
		state.closed = true;
		state.controller.abort();
	}

	// The first verification inside a guarded request uses up its ticket; a used one admits nothing.
	function take(): Ticket | undefined {
		const ticket = tickets.getStore();
		if (!ticket || ticket.ran) return undefined;
		ticket.ran = true;
		return ticket;
	}

	function deny(audit: SiwcAudit, ticket: Ticket | undefined, problems: readonly string[]): never {
		if (!ticket) send(audit, undefined, problems);
		else if (!ticket.audited) {
			ticket.audited = true;
			send(audit, ticket.state, problems);
		}
		return refuse();
	}

	function draft(input: AiVerifierInput, audit: SiwcAudit): void {
		const ticket = take();
		if (ticket?.kind !== "draft" || !live(ticket.state)) deny(audit, ticket, [OUTSIDE]);
		const { draft: request, settings, endpoint } = input.binding;
		if (settings.kind !== "responses" || endpoint !== SIWC_RESPONSES_URL)
			deny(audit, ticket, [NOT_PLAN]);
		const verdict = verify(
			{ method: "POST", url: endpoint, headers: [...input.headers], body: input.body },
			pinOf(request.model, settings.effort),
			request,
		);
		if (!verdict.ok) deny(audit, ticket, verdict.problems);
		exactBody(input.body, verdict.request.body);
		// Passes only the draft whose canonical bytes the guard handed on for this request. It sees
		// the parsed body, not the captured bytes, so those are the guard's bytes only while the
		// guard alone calls the inner broker for the plan profile and nothing alters its candidate.
		if (ticket.sent !== canonicalize(verdict.request.body)) refuse();
		ticket.verified = true;
	}

	function models(input: AiMetadataVerifierInput, audit: SiwcAudit): void {
		const ticket = take();
		const binding = input.binding;
		if (ticket?.kind !== "models" || !live(ticket.state) || ticket.operation !== binding.operation)
			deny(audit, ticket, [OUTSIDE]);
		if (
			Object.hasOwn(binding, "call") ||
			!("configuration" in binding) ||
			binding.configuration.profile !== SIWC_PROFILE ||
			Object.hasOwn(binding.input, "model")
		)
			deny(audit, ticket, [NOT_PLAN]);
		const verdict = verify({
			method: input.method,
			url: input.url,
			headers: [...input.headers],
			...(input.body.byteLength === 0 ? {} : { body: input.body }),
		});
		if (!verdict.ok) deny(audit, ticket, verdict.problems);
		ticket.verified = true;
	}

	function createSiwcAiProfileRegistry(audit: SiwcAudit): AiProfileRegistry {
		if (typeof audit !== "function") refuse();
		const plan: AiProfileRegistration = Object.freeze({
			profile: SIWC_PROFILE,
			verify: (input: AiVerifierInput) => draft(input, audit),
			verifyMetadata: (input: AiMetadataVerifierInput) => models(input, audit),
			endpoint: SIWC_RESPONSES_URL,
		});
		return createRegistry([...builtinRegistrations, plan]);
	}

	// Own data properties only: a getter, a proxy or an extra member is no native binding.
	function value(source: unknown, key: string): unknown {
		const descriptor = Object.getOwnPropertyDescriptor(record(source), key);
		if (!descriptor || !Object.hasOwn(descriptor, "value")) refuse();
		return descriptor.value;
	}

	// The hub may name a draft's authentication and destination; the plan takes only its own.
	function draftFields(binding: unknown): Record<string, unknown> {
		const native = fields(
			binding,
			["draft", "settings", "endpoint", "authentication", "expectedDestination"],
			["draft", "settings", "endpoint"],
		);
		if ((native.authentication ?? "provider-key") !== "provider-key") refuse();
		if ((native.expectedDestination ?? "cloud") !== "cloud") refuse();
		return native;
	}

	function shape(binding: unknown): Shape | undefined {
		try {
			if (Object.hasOwn(record(binding), "operation"))
				return {
					kind: "models",
					native: fields(binding, ["operation", "configuration", "input", "call"], ["operation"]),
				};
			return { kind: "draft", native: draftFields(binding) };
		} catch {
			return undefined;
		}
	}

	function planBinding(binding: Shape): boolean {
		try {
			const { native } = binding;
			if (binding.kind === "draft")
				return (
					value(native.settings, "kind") === "responses" && native.endpoint === SIWC_RESPONSES_URL
				);
			if (Object.hasOwn(native, "call")) return false;
			const configuration = fields(
				native.configuration,
				["profile", "endpoint", "model"],
				["profile", "endpoint"],
			);
			const input = fields(native.input, ["model"], []);
			return (
				configuration.profile === SIWC_PROFILE &&
				configuration.endpoint === MODELS_ORIGIN &&
				!Object.hasOwn(input, "model")
			);
		} catch {
			return false;
		}
	}

	function refusedStream(): ProviderHttpStream {
		const error = new HttpError();
		const response = Promise.reject(error);
		const completion = Promise.reject(error);
		void response.catch(() => undefined);
		void completion.catch(() => undefined);
		return Object.freeze({ response, completion, start: () => undefined, cancel: () => undefined });
	}

	function guardSiwcPlanBroker(broker: ProviderHttpBroker, audit: SiwcAudit): SiwcPlanBroker {
		if (typeof audit !== "function") refuse();
		const refuseWith = (state: CallState | undefined, problem: string): never => {
			send(audit, state, [problem]);
			throw new HttpError();
		};
		const admit = (call: unknown, binding: unknown, credential: unknown): Ticket => {
			const state = stateOf(call);
			if (!state || !live(state)) return refuseWith(state, OUTSIDE);
			let owner = false;
			try {
				const selected = fields(
					credential,
					["ownerKind", "ownerId", "kind"],
					["ownerKind", "ownerId"],
				);
				owner = selected.ownerKind === "provider" && selected.ownerId === state.instance;
			} catch {
				owner = false;
			}
			if (!owner) return refuseWith(state, OTHER_INSTANCE);
			if (state.operation === "ai_describe") return refuseWith(state, IN_DESCRIBE);
			const native = shape(binding);
			if (!native) return refuseWith(state, NO_BINDING);
			if (native.kind === "draft" && state.operation !== "ai_draft_generate")
				return refuseWith(state, DRAFT_OUTSIDE);
			if (native.kind === "models") {
				if (state.operation !== "ai_models_list" && state.operation !== "ai_probe")
					return refuseWith(state, LIST_OUTSIDE);
				if (native.native.operation !== state.operation) return refuseWith(state, OTHER_OPERATION);
			}
			if (!planBinding(native)) return refuseWith(state, NOT_PLAN);
			if (state.remaining < 1) return refuseWith(state, SPENT);
			state.remaining--;
			return {
				state,
				kind: native.kind,
				operation: native.native.operation,
				problems: undefined,
				sent: undefined,
				ran: false,
				verified: false,
				audited: false,
			};
		};
		// The model list goes on as it came; the ticket keeps why the plan verifier refuses it.
		const checkList = (ticket: Ticket, candidate: unknown): void => {
			try {
				const value = fields(
					candidate,
					["method", "url", "headers", "body"],
					["method", "url", "headers"],
				);
				const body = Object.hasOwn(value, "body") ? bytes(value.body) : undefined;
				const verdict = verify({
					method: value.method,
					url: value.url,
					headers: value.headers,
					...(body?.byteLength ? { body } : {}),
				} as SiwcRequest);
				if (!verdict.ok) ticket.problems = verdict.problems;
			} catch {
				ticket.problems = [UNREADABLE];
			}
		};
		// A draft that verifies goes on as the canonical bytes of the request verify() rebuilt; a body
		// holding far more containers and items than any draft, past DRAFT_NODE_MARGIN, is refused
		// here, unparsed; any other candidate goes on as it came, for the inner broker to refuse, and
		// the ticket keeps why.
		const canonicalDraft = (ticket: Ticket, candidate: unknown, binding: unknown): unknown => {
			let oversized = false;
			try {
				const value = fields(candidate, ["method", "url", "headers", "body"]);
				const native = draftFields(binding);
				const request = fields(native.draft, ["model", "system", "prompt", "contextIds"]);
				const settings = fields(native.settings, ["kind", "effort"], ["kind"]);
				const body = bytes(value.body);
				oversized = nodes(body, maxDraftNodes) > maxDraftNodes;
				if (oversized) throw new HttpError();
				const verdict = verify(
					{
						method: value.method,
						url: value.url,
						headers: value.headers,
						body: parseStrict(body),
					} as SiwcRequest,
					pinOf(request.model, settings.effort),
					request as unknown as DraftRequest,
				);
				if (!verdict.ok) {
					ticket.problems = verdict.problems;
					return candidate;
				}
				const sent = canonicalize(verdict.request.body);
				const next = Object.freeze({ ...value, body: encoder.encode(sent) });
				ticket.sent = sent;
				return next;
			} catch (error) {
				ticket.problems = [UNREADABLE];
				if (oversized) throw error;
				return candidate;
			}
		};
		const checked = (ticket: Ticket, candidate: unknown, binding: unknown): unknown => {
			if (ticket.kind === "draft") return canonicalDraft(ticket, candidate, binding);
			checkList(ticket, candidate);
			return candidate;
		};
		// An inner refusal the plan verifier didn't report is reported once: by the reasons the guard's
		// own check gave, else by where it happened. A request that ended before verification spends its
		// ticket too, so nothing later takes it.
		const settle = (ticket: Ticket): void => {
			ticket.ran = true;
			if (ticket.audited) return;
			ticket.audited = true;
			send(audit, ticket.state, ticket.verified ? [ENDED] : (ticket.problems ?? [BEFORE]));
		};
		return Object.freeze<SiwcPlanBroker>({
			async execute(call, candidate, binding, reference, credential, signal, assertNativeCurrent) {
				const ticket = admit(call, binding, credential);
				try {
					const within = AbortSignal.any([signal, ticket.state.signal]);
					const request = checked(ticket, candidate, binding);
					return await tickets.run(ticket, () =>
						broker.execute(
							SIWC_PROFILE,
							request,
							binding,
							reference,
							credential,
							within,
							assertNativeCurrent,
						),
					);
				} catch {
					settle(ticket);
					throw new HttpError();
				}
			},
			stream(call, candidate, binding, reference, credential, signal, sink, assertNativeCurrent) {
				let ticket: Ticket;
				let inner: ProviderHttpStream;
				try {
					ticket = admit(call, binding, credential);
				} catch {
					return refusedStream();
				}
				try {
					const within = AbortSignal.any([signal, ticket.state.signal]);
					const request = checked(ticket, candidate, binding);
					inner = tickets.run(ticket, () =>
						broker.stream(
							SIWC_PROFILE,
							request,
							binding,
							reference,
							credential,
							within,
							sink,
							assertNativeCurrent,
						),
					);
				} catch {
					settle(ticket);
					return refusedStream();
				}
				const fail = (): never => {
					settle(ticket);
					throw new HttpError();
				};
				const response = inner.response.then((result) => result, fail);
				const completion = inner.completion.then(() => undefined, fail);
				void response.catch(() => undefined);
				void completion.catch(() => undefined);
				return Object.freeze({
					response,
					completion,
					start: () => inner.start(),
					cancel: () => inner.cancel(),
				});
			},
		});
	}

	return Object.freeze({
		verify,
		siwcDraftBody,
		beginSiwcCall,
		closeSiwcCall,
		createSiwcAiProfileRegistry,
		guardSiwcPlanBroker,
	});
}
