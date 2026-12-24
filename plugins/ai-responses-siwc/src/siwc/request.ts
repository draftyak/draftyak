import {
	buildRequest,
	createClient,
	type DraftRequest,
	ResponsesError,
	type ResponsesFetch,
	type Settings,
} from "@draftyak/ai-responses-api";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import type { PluginContext } from "@draftyak/sdk/context";

export const PLAN_RESPONSES_URL = "https://api.openai.com/v1/responses";
export const PLAN_MODELS_URL = "https://api.openai.com/v1/models";

export interface PlanFetch {
	/** The host fetch, always streamed. */
	readonly fetch: ResponsesFetch;
	/** The first rejection the host fetch raised while its signal was live, if any. */
	readonly rejection: () => { readonly reason: unknown } | undefined;
}

/**
 * One call's host fetch. The SDK wrapper turns any fetch rejection into its own error, so the
 * host's refusal is kept here. A rejection that follows the call's own abort is the reader's
 * to report.
 */
export function planFetch(context: Pick<PluginContext, "fetch">): PlanFetch {
	let first: { readonly reason: unknown } | undefined;
	return Object.freeze({
		async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
			try {
				return await context.fetch(input, { ...init, stream: true });
			} catch (reason) {
				if (!init?.signal?.aborted) first ??= Object.freeze({ reason });
				throw reason;
			}
		},
		rejection: () => first,
	});
}

/**
 * Refuses a draft whose request body the host channel can't carry inline. The measured JSON is
 * what the SDK sends.
 */
export function checkPlanDraftSize(input: DraftRequest, settings: Settings): void {
	const body = JSON.stringify(buildRequest(input, settings).body);
	if (Buffer.byteLength(body) > MAX_INLINE_BYTES) throw new ResponsesError("INVALID_INPUT");
}

/** One draft POST through the hardened SDK client; the unread answer comes back, non-2xx too. */
export function sendPlanDraft(
	fetch: ResponsesFetch,
	input: DraftRequest,
	settings: Settings,
	signal: AbortSignal,
): Promise<Response> {
	return createClient(fetch).send(input, settings, signal);
}

/** One bodiless model-list GET, with no query and never a model path. */
export function sendPlanModels(fetch: ResponsesFetch, signal: AbortSignal): Promise<Response> {
	return fetch(PLAN_MODELS_URL, {
		method: "GET",
		headers: [
			["accept", "application/json"],
			["authorization", "Bearer brokered"],
		],
		signal,
	});
}
