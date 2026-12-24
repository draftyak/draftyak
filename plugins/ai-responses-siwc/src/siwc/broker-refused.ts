import { ResponsesError } from "@draftyak/ai-responses-api";
import { parseStrict } from "@draftyak/protocol/jcs";
import { SiwcFailure } from "./failure.ts";
import { record } from "./limits.ts";

export type PlanRefusalCode =
	| "REAUTH_REQUIRED"
	| "INVALID_CLIENT"
	| "PLAN_USAGE_DISABLED"
	| "UNAVAILABLE";
/** The hub's session codes; the hub's own table is their source. */
export const PLAN_REFUSAL_CODES: readonly PlanRefusalCode[] = Object.freeze([
	"REAUTH_REQUIRED",
	"INVALID_CLIENT",
	"PLAN_USAGE_DISABLED",
	"UNAVAILABLE",
] as const);
export const PLAN_REFUSAL_STATUS: Readonly<Record<PlanRefusalCode, 401 | 403 | 503>> =
	Object.freeze({
		REAUTH_REQUIRED: 401,
		INVALID_CLIENT: 403,
		PLAN_USAGE_DISABLED: 403,
		UNAVAILABLE: 503,
	});

function exactHeaders(headers: Headers): boolean {
	const rows = [...headers];
	return (
		rows.length === 2 &&
		headers.get("content-type") === "application/json" &&
		headers.get("x-should-retry") === "false"
	);
}

/**
 * The hub's own refusal, answered before anything left for the API: the exact status, headers and
 * bytes, or undefined. The broker passes on only content-type and retry-after from upstream, so
 * x-should-retry marks the hub's answer. A session code at its status maps back to itself; any
 * other string code, broker_refused included, is BROKER_REFUSED. Neither the code nor a message
 * is ever kept.
 */
export function brokerRefusal(
	status: number,
	headers: Headers,
	text: string,
): SiwcFailure | undefined {
	if (status !== 401 && status !== 403 && status !== 503) return undefined;
	let body: unknown;
	try {
		if (!exactHeaders(headers) || typeof text !== "string") return undefined;
		body = parseStrict(text);
	} catch {
		return undefined;
	}
	if (!record(body) || Object.keys(body).length !== 1 || !record(body.error)) return undefined;
	const { error } = body;
	const code = error.code;
	if (
		Object.keys(error).length !== 2 ||
		error.type !== "broker_refused" ||
		typeof code !== "string" ||
		text !== JSON.stringify({ error: { type: "broker_refused", code } })
	)
		return undefined;
	const session = PLAN_REFUSAL_CODES.find((known) => known === code);
	return new SiwcFailure(
		"broker",
		session !== undefined && PLAN_REFUSAL_STATUS[session] === status ? session : "BROKER_REFUSED",
		{ status, shape: "error-object" },
	);
}

/**
 * Classifies a rejection of the host fetch promise, and nothing else. The hub's error carries no
 * content, so a refusal on its side reads the same as a lookup, connection or capacity failure
 * there: no answer arrived, and a later try may get one.
 */
export function hostRefusal(_error: unknown, signal: AbortSignal): SiwcFailure | ResponsesError {
	if (signal.aborted) return new ResponsesError("ABORTED");
	return new SiwcFailure("host", "STREAM_INTERRUPTED");
}
