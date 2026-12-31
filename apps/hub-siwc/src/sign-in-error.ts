import { siwcIdentifier } from "./auth-host.ts";

// The sign-in's failures as codes and content-free facts. Ported from spike S7 (src/errors.ts).

export type SiwcSignInCode =
	| "INSTANCE_UNKNOWN"
	| "ACTOR_MISMATCH"
	| "SIGN_IN_BUSY"
	| "SIGN_IN_STALE"
	| "PORT_IN_USE"
	| "SIGN_IN_FAILED"
	| "ID_TOKEN_INVALID"
	| "INVALID_CLIENT";

export const SIWC_SIGN_IN_CODES: readonly SiwcSignInCode[] = Object.freeze([
	"INSTANCE_UNKNOWN",
	"ACTOR_MISMATCH",
	"SIGN_IN_BUSY",
	"SIGN_IN_STALE",
	"PORT_IN_USE",
	"SIGN_IN_FAILED",
	"ID_TOKEN_INVALID",
	"INVALID_CLIENT",
]);

/** The only details a sign-in failure may carry, besides the loopback address a port refusal names. */
export const SIWC_SIGN_IN_DETAILS: readonly string[] = Object.freeze([
	"host ID differs",
	"descriptor differs",
	"registration incomplete",
	"another client",
	"another account",
	"issuer mix-up",
	"authorization url",
	"discovery",
	"token refused",
	"token response incomplete",
	"redirect",
	"unavailable",
	"jwks unavailable",
	"unknown signing key",
	"signature",
	"issuer",
	"audience",
	"authorized party",
	"expired",
	"issued in the future",
	"nonce",
	"subject",
	"malformed",
	"too large",
	"timeout",
	"aborted",
	"closed",
]);

const PORT_DETAIL = /^(?:127\.0\.0\.1|\[::1\]):(?:0|[1-9][0-9]{0,4})$/;

export interface SiwcSignInFacts {
	readonly status?: number;
	readonly apiCode?: string;
	readonly requestId?: string;
	readonly detail?: string;
}

function knownDetail(code: SiwcSignInCode, detail: unknown): string | undefined {
	if (typeof detail !== "string") return undefined;
	if (SIWC_SIGN_IN_DETAILS.includes(detail)) return detail;
	return code === "PORT_IN_USE" && PORT_DETAIL.test(detail) ? detail : undefined;
}

export class SiwcSignInError extends Error {
	override name = "SiwcSignInError";
	readonly code: SiwcSignInCode;
	readonly facts: SiwcSignInFacts;

	constructor(code: SiwcSignInCode, facts: SiwcSignInFacts = {}) {
		if (!SIWC_SIGN_IN_CODES.includes(code)) throw new TypeError("Unknown sign-in code");
		super(`sign-in: ${code}`);
		this.code = code;
		const status = facts.status;
		const apiCode = siwcIdentifier(facts.apiCode);
		const requestId = siwcIdentifier(facts.requestId);
		const detail = knownDetail(code, facts.detail);
		this.facts = Object.freeze({
			...(typeof status === "number" &&
				Number.isSafeInteger(status) &&
				status >= 100 &&
				status <= 999 && { status }),
			...(apiCode !== undefined && { apiCode }),
			...(requestId !== undefined && { requestId }),
			...(detail !== undefined && { detail }),
		});
	}
}
