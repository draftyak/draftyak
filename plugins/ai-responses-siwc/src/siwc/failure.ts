import { ResponsesError } from "@draftyak/ai-responses-api";
import { type PluginErrorCode as Code, PluginErrorCode } from "@draftyak/protocol/errors";
import { PluginError } from "@draftyak/sdk/errors";
import type { PlanRefusalCode } from "./broker-refused.ts";
import { record } from "./limits.ts";

/** An upstream string is kept in a fact only when it passes; otherwise it is dropped. */
export const SIWC_IDENTIFIER: RegExp = /^[A-Za-z0-9_.[\]-]{1,80}$/;

export type SiwcFailureSource = "broker" | "host" | "http" | "event" | "stream";
export interface SiwcFailureFacts {
	readonly status?: number;
	readonly apiCode?: string;
	readonly param?: string;
	readonly retryAfterMs?: number;
	/** Tells a direct admission refusal ({detail}) from an API error ({error: {...}}). */
	readonly shape?: "error-object" | "detail" | "event" | "none";
}

const SHAPES: readonly unknown[] = ["error-object", "detail", "event", "none"];

function validRetry(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const identifier = (value: unknown): string | undefined =>
	typeof value === "string" && SIWC_IDENTIFIER.test(value) ? value : undefined;

// Only numbers, identifiers and a closed shape are kept, whatever the caller hands in.
function checkedFacts(facts: SiwcFailureFacts): SiwcFailureFacts {
	const apiCode = identifier(facts.apiCode);
	const param = identifier(facts.param);
	return Object.freeze({
		...(typeof facts.status === "number" && Number.isSafeInteger(facts.status)
			? { status: facts.status }
			: {}),
		...(apiCode === undefined ? {} : { apiCode }),
		...(param === undefined ? {} : { param }),
		...(validRetry(facts.retryAfterMs) ? { retryAfterMs: facts.retryAfterMs } : {}),
		...(SHAPES.includes(facts.shape) ? { shape: facts.shape } : {}),
	});
}

/** A plan failure as content-free facts: codes, a status and the body's shape, never text. */
export class SiwcFailure extends Error {
	readonly source: SiwcFailureSource;
	readonly code: PlanRefusalCode | "BROKER_REFUSED" | "STREAM_INTERRUPTED" | null;
	readonly facts: SiwcFailureFacts;
	constructor(source: SiwcFailureSource, code: SiwcFailure["code"], facts: SiwcFailureFacts = {}) {
		super(`siwc: ${source}`);
		this.name = "SiwcFailure";
		this.source = source;
		this.code = code;
		this.facts = checkedFacts(facts);
	}
}

function field(value: unknown, key: string): unknown {
	try {
		return record(value) ? value[key] : undefined;
	} catch {
		return undefined;
	}
}

// A retry-after value as whole seconds or an exact IMF date, ported from
// plugins/ai-responses-api/src/shared.ts.
function retryHint(value: unknown, now: number): number | undefined {
	if (typeof value !== "string") return undefined;
	const hint = value.replace(/^[ \t]+|[ \t]+$/g, "");
	let milliseconds: number;
	if (/^[0-9]+$/.test(hint)) milliseconds = Number(hint) * 1_000;
	else {
		if (
			!/^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(hint)
		)
			return undefined;
		const at = Date.parse(hint);
		if (!Number.isSafeInteger(now) || !Number.isFinite(at) || new Date(at).toUTCString() !== hint)
			return undefined;
		milliseconds = Math.max(0, at - now);
	}
	return validRetry(milliseconds) ? milliseconds : undefined;
}

// retryAfter, ported from plugins/ai-responses-api/src/shared.ts.
function retryAfter(
	error: unknown,
	result: unknown,
	nested: unknown,
	now: number,
): number | undefined {
	for (const value of [
		field(error, "retryAfterMs"),
		field(result, "retryAfterMs"),
		field(nested, "retryAfterMs"),
	])
		if (validRetry(value)) return value;
	const headers = field(error, "headers");
	let value: unknown;
	try {
		if (headers instanceof Headers) value = headers.get("retry-after");
		else if (record(headers)) {
			const keys = Object.keys(headers);
			if (keys.length > 64) return undefined;
			const names = keys.filter((key) => key.length === 11 && key.toLowerCase() === "retry-after");
			if (names.length === 1) value = field(headers, names[0] as string);
		}
	} catch {
		return undefined;
	}
	return retryHint(value, now);
}

function pluginError(code: Code, retryAfterMs?: number): PluginError {
	return new PluginError(code, validRetry(retryAfterMs) ? { retryAfterMs } : {});
}

/** The API's code for a model it doesn't have, or that the account can't use. */
const MODEL_NOT_FOUND = "model_not_found";

// normalizeError's mapping, ported from plugins/ai-responses-api/src/shared.ts, with the contract's
// INVALID_INPUT for a model the plan doesn't offer. With `carried`, only a contract code the value
// already holds counts.
function normalized(error: unknown, carried: boolean, now: number): PluginError | undefined {
	const nested = field(error, "error");
	const result = field(error, "result");
	const codes = [field(error, "code"), field(result, "code"), field(nested, "code")];
	const retry = retryAfter(error, result, nested, now);
	for (const value of codes) {
		const parsed = PluginErrorCode.safeParse(value);
		if (parsed.success) return pluginError(parsed.data, retry);
	}
	if (carried) return undefined;
	const status = field(error, "status") ?? field(error, "statusCode");
	const code: Code = codes.includes("insufficient_quota")
		? "QUOTA_EXCEEDED"
		: codes.includes(MODEL_NOT_FOUND)
			? "INVALID_INPUT"
			: status === 401 || codes.includes("invalid_api_key")
				? "AUTH_REVOKED"
				: status === 403 || codes.includes("permission_denied")
					? "PERMISSION_DENIED"
					: status === 429 || codes.includes("rate_limit_exceeded")
						? "RATE_LIMITED"
						: status === 404
							? "INVALID_INPUT"
							: "TRANSIENT";
	return pluginError(code, retry);
}

/** What an error answer may keep: its status, an identifier-shaped code and param, and its shape. */
export function failureFacts(status: number, headers: Headers, body: unknown): SiwcFailureFacts {
	const error = record(body) && record(body.error) ? body.error : undefined;
	const retryAfterMs = retryAfter({ headers }, undefined, undefined, Date.now());
	return checkedFacts({
		status,
		...(error ? { apiCode: error.code as string, param: error.param as string } : {}),
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		shape: error
			? "error-object"
			: record(body) && Object.hasOwn(body, "detail")
				? "detail"
				: "none",
	});
}

const BROKER: Readonly<Record<string, Code>> = Object.freeze({
	REAUTH_REQUIRED: "AUTH_REVOKED",
	INVALID_CLIENT: "AUTH_REVOKED",
	PLAN_USAGE_DISABLED: "PERMISSION_DENIED",
	UNAVAILABLE: "TRANSIENT",
	BROKER_REFUSED: "INVALID_INPUT",
});
const HOST: Readonly<Record<string, Code>> = Object.freeze({
	STREAM_INTERRUPTED: "TRANSIENT",
});

/** Everything but the plan's documented errors: fixed codes and numeric hints, never a detail. */
export function siwcPluginError(error: unknown): PluginError {
	if (error instanceof PluginError) return error;
	const now = Date.now();
	if (error instanceof SiwcFailure) {
		const { source, code, facts } = error;
		if (source === "http") {
			const answer = {
				status: facts.status,
				retryAfterMs: facts.retryAfterMs,
				error: { code: facts.apiCode },
			};
			return normalized(answer, false, now) ?? pluginError("TRANSIENT");
		}
		if (source === "event" && facts.apiCode === MODEL_NOT_FOUND)
			return pluginError("INVALID_INPUT");
		const table = source === "broker" ? BROKER : source === "host" ? HOST : undefined;
		const mapped = table && code !== null && Object.hasOwn(table, code) ? table[code] : undefined;
		return pluginError(mapped ?? "TRANSIENT");
	}
	if (error instanceof ResponsesError)
		return pluginError(error.code === "ABORTED" ? "TRANSIENT" : error.code, error.retryAfterMs);
	return normalized(error, true, now) ?? pluginError("TRANSIENT");
}
