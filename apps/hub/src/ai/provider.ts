import {
	checkDraftOutcome,
	type DraftOutcome,
	type DraftRequest,
} from "@draftyak/protocol/ai-provider-v1";
import type { ContextId } from "@draftyak/protocol/draft-output";
import type { PluginErrorCode, PluginErrorResult } from "@draftyak/protocol/errors";
import type { ResultCheck } from "@draftyak/protocol/extension";
import type { WorkScope } from "../jobs/database.ts";
import { JOB_MAX_RETRY_MS } from "../jobs/queue.ts";
import type { EndpointClassification } from "../policy/classification.ts";
import type { ProviderConsentTarget } from "../policy/consent.ts";
import type { ProviderCallOrigin } from "./providers/on-demand.ts";

export type DraftProviderFailure =
	| "KEY_REFUSED"
	/** The provider doesn't offer the model, or doesn't take such a request for it. */
	| "REQUEST_REFUSED"
	| "RATE_LIMITED"
	| "QUOTA_EXCEEDED"
	| "TIMED_OUT"
	| "UNAVAILABLE";

/** A fixed reason. Nothing the provider said goes with it. */
export class DraftProviderError extends Error {
	readonly reason: DraftProviderFailure;
	readonly retryAfterMs: number | null;
	constructor(reason: DraftProviderFailure = "UNAVAILABLE", retryAfterMs: number | null = null) {
		super(reason);
		this.name = "DraftProviderError";
		this.reason = reason;
		this.retryAfterMs =
			retryAfterMs !== null && retryAfterMs >= 0
				? Math.min(Math.ceil(retryAfterMs), JOB_MAX_RETRY_MS)
				: null;
	}
}

/** What the hub lends a provider for one request. */
export interface DraftProviderCall {
	/** Aborts when the owner cancels, the time is up or the run may not go on. */
	readonly signal: AbortSignal;
	/** A sign of work. The hub gives up 30 s after the last one, and after 10 minutes in any case. */
	readonly onProgress: () => void;
	/** Classifies the endpoint and checks consent again. Await it before each disclosure. */
	readonly authorize: () => Promise<EndpointClassification["resolution"]>;
	/** The synchronous check right before bytes leave: consent, draft, lease and provider. */
	readonly assertCurrent: () => undefined;
	/** What caused the request. A provider that only the owner may call refuses one without it. */
	readonly origin?: ProviderCallOrigin;
}

/** One model of one provider instance, for one account. */
export interface DraftProvider {
	readonly target: ProviderConsentTarget;
	readonly model: string;
	/** One request to one model: no retry, no fallback. Rejects with a DraftProviderError. */
	generate(request: DraftRequest, call: DraftProviderCall): Promise<DraftOutcome>;
	/** Throws once the last request's answer may no longer be used, such as after a new key. */
	revalidate(scope: WorkScope): void;
	/** Stops the work and resolves when none of it is left. */
	close(): Promise<void>;
}

const REASONS: Readonly<Partial<Record<PluginErrorCode, DraftProviderFailure>>> = Object.freeze({
	AUTH_EXPIRED: "KEY_REFUSED",
	AUTH_REVOKED: "KEY_REFUSED",
	PERMISSION_DENIED: "KEY_REFUSED",
	INVALID_INPUT: "REQUEST_REFUSED",
	NOT_FOUND: "REQUEST_REFUSED",
	UNSUPPORTED: "REQUEST_REFUSED",
	RATE_LIMITED: "RATE_LIMITED",
	QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
});

/** The value of a checked plugin result. An error becomes its fixed reason. */
export function readProviderResult(checked: ResultCheck): unknown {
	if (!checked.ok) throw new DraftProviderError();
	if (!checked.isError) return checked.value;
	const { code, retryAfterMs } = checked.value as PluginErrorResult;
	throw new DraftProviderError(REASONS[code] ?? "UNAVAILABLE", retryAfterMs ?? null);
}

/** Reads a plugin's `ai_draft_generate` result. */
export function readDraftResult(result: unknown, contextIds: readonly ContextId[]): DraftOutcome {
	return readProviderResult(checkDraftOutcome(result, contextIds)) as DraftOutcome;
}
