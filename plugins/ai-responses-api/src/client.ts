import { type DraftRequest, ModelId } from "@draftyak/protocol/ai-provider-v1";
import { HOST_DRAFT_TOTAL_TIMEOUT_MS } from "@draftyak/protocol/host-channel";
import OpenAI, { APIConnectionError } from "openai";
import { buildRequest, type ResponsesRequest, type Settings } from "./request.ts";
import {
	CONSUMER_TIMEOUT_MS,
	type CompletedTransport,
	completedResponse,
	metadataResponse,
} from "./runner.ts";
import { normalizeError, ResponsesError } from "./shared.ts";

export type ResponsesFetch = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export interface ResponsesSdkClient {
	readonly send: (
		input: DraftRequest,
		settings?: Settings,
		signal?: AbortSignal,
	) => Promise<Response>;
}

const quietLogger = Object.freeze({ debug() {}, info() {}, warn() {}, error() {} });

class RawHttpResponse extends Error {
	readonly response: Response;
	constructor(response: Response) {
		super("Unconsumed HTTP response");
		this.response = response;
	}
}

class FetchFailure extends Error {
	readonly error: ResponsesError;
	constructor(error: unknown) {
		super("Normalized injected-fetch failure");
		this.error = normalizeError(error);
	}
}

function rawResponse(error: unknown): Response | undefined {
	return error instanceof APIConnectionError && error.cause instanceof RawHttpResponse
		? error.cause.response
		: undefined;
}

function cancelBody(response: Response | undefined): void {
	try {
		void Promise.resolve(response?.body?.cancel()).catch(() => undefined);
	} catch {
		// Cleanup cannot delay or replace the caller's cancellation result.
	}
}

function makeSdk(fetch: ResponsesFetch, capture: (response: Response | undefined) => void): OpenAI {
	if (Reflect.has(process.env, "OPENAI_CUSTOM_HEADERS")) throw new ResponsesError("INVALID_INPUT");
	// This pinned SDK otherwise reads custom-header environment values even with explicit defaults.
	return new OpenAI({
		fetch: async (url, init) => {
			let response: Response;
			try {
				response = await fetch(url, init);
			} catch (error) {
				throw new FetchFailure(error);
			}
			capture(response);
			if (init?.signal?.aborted) {
				capture(undefined);
				cancelBody(response);
				throw new ResponsesError("TRANSIENT");
			}
			// The SDK parses non-2xx bodies before .asResponse(); intercept without reading them.
			if (!response.ok) throw new RawHttpResponse(response);
			return response;
		},
		apiKey: "brokered",
		adminAPIKey: null,
		organization: null,
		project: null,
		webhookSecret: null,
		baseURL: "https://api.openai.com/v1",
		defaultQuery: {},
		fetchOptions: { redirect: "manual" },
		maxRetries: 0,
		logLevel: "off",
		logger: quietLogger,
		defaultHeaders: {
			"user-agent": null,
			"x-stainless-lang": null,
			"x-stainless-package-version": null,
			"x-stainless-os": null,
			"x-stainless-arch": null,
			"x-stainless-runtime": null,
			"x-stainless-runtime-version": null,
			"x-stainless-retry-count": null,
			"x-stainless-timeout": null,
			"x-stainless-helper-method": null,
		},
	});
}

function validateFetch(fetch: ResponsesFetch): void {
	if (typeof fetch !== "function" || Reflect.has(process.env, "OPENAI_CUSTOM_HEADERS"))
		throw new ResponsesError("INVALID_INPUT");
}

async function sendSdk(
	fetch: ResponsesFetch,
	operation: (client: OpenAI) => Promise<Response>,
	signal?: AbortSignal,
): Promise<Response> {
	if (signal?.aborted) throw new ResponsesError("ABORTED");
	let ownedResponse: Response | undefined;
	const client = makeSdk(fetch, (received) => {
		ownedResponse = received;
	});
	let response: Response;
	try {
		response = await operation(client);
	} catch (error) {
		if (signal?.aborted) {
			cancelBody(ownedResponse);
			throw new ResponsesError("ABORTED");
		}
		const raw = rawResponse(error);
		if (!raw) {
			cancelBody(ownedResponse);
			if (error instanceof APIConnectionError && error.cause instanceof FetchFailure)
				throw error.cause.error;
			throw normalizeError(error);
		}
		response = raw;
	}
	if (signal?.aborted) {
		cancelBody(ownedResponse);
		throw new ResponsesError("ABORTED");
	}
	return response;
}

// Only this package's validated request builder supplies this internal SDK seam.
async function sendRequest(
	fetch: ResponsesFetch,
	request: ResponsesRequest,
	signal?: AbortSignal,
	timeout?: number,
): Promise<Response> {
	const { body } = request;
	return sendSdk(
		fetch,
		(client) =>
			client.responses
				.create(
					{ ...body, input: body.input.map((item) => ({ ...item })) },
					{ signal, ...(timeout === undefined ? {} : { timeout }) },
				)
				.asResponse(),
		signal,
	);
}

/** Returns the original unread HTTP response, including non-2xx. */
export function createClient(fetch: ResponsesFetch): ResponsesSdkClient {
	validateFetch(fetch);
	return Object.freeze({
		async send(
			input: DraftRequest,
			settings: Settings = {},
			signal?: AbortSignal,
		): Promise<Response> {
			if (signal?.aborted) throw new ResponsesError("ABORTED");
			return sendRequest(fetch, buildRequest(input, settings), signal);
		},
	});
}

/**
 * Consumes the SDK wire response for generateDraft's already-built request. `received` hears of each
 * piece of it.
 */
export function createCompletedTransport(
	fetch: ResponsesFetch,
	received?: () => void,
): CompletedTransport {
	validateFetch(fetch);
	return (request, { signal }) =>
		completedResponse(
			(consumerSignal) => sendRequest(fetch, request, consumerSignal, HOST_DRAFT_TOTAL_TIMEOUT_MS),
			signal,
			received,
		);
}

/** Internal metadata operations keep SDK JSON decoding behind the bounded reader. */
export async function modelMetadata(
	fetch: ResponsesFetch,
	model?: string,
	signal?: AbortSignal,
): Promise<unknown> {
	validateFetch(fetch);
	if (model !== undefined && !ModelId.safeParse(model, { jitless: true }).success)
		throw new ResponsesError("INVALID_INPUT");
	return metadataResponse(
		(consumerSignal) =>
			sendSdk(
				fetch,
				(client) => {
					const options = { signal: consumerSignal, timeout: CONSUMER_TIMEOUT_MS };
					return model === undefined
						? client.models.list(options).asResponse()
						: client.models.retrieve(model, options).asResponse();
				},
				consumerSignal,
			),
		signal,
		model !== undefined,
	);
}
