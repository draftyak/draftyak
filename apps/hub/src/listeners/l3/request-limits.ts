import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { Clock } from "../../kernel/clock.ts";
import { address as parseAddress } from "./peer-policy.ts";

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_BURST = 10_000;
const MAX_REFILL_MS = 24 * HOUR_MS;
const MAX_KEYS = 65_536;

export const ROUTE_CLASSES = [
	"authorize",
	"token",
	"revoke",
	"metadata",
	"interaction",
	"mcp",
] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

/**
 * What each step of a sign-in counts as. The last, the provider's resume step, counts like the
 * first: it replaces a sign-in that has no answer yet with a new one, and the owner is asked again.
 * Only the first names its client.
 */
export const SIGN_IN_STEPS = {
	"/oauth/authorize": "authorize",
	"/oauth/interaction/:uid": "interaction",
	"/oauth/interaction/:uid/status": "interaction",
	"/oauth/interaction/:uid/finish": "interaction",
	"/oauth/authorize/:uid": "authorize",
} as const;

export interface BucketLimit {
	/** How many requests a full bucket lets through at once. */
	readonly burst: number;
	/** How long it takes to get one of them back. */
	readonly refillMs: number;
}
export interface RouteLimits {
	readonly address: BucketLimit;
	/** For requests that name their client. */
	readonly client: BucketLimit;
	/** For all callers together, so made-up addresses and client IDs don't get around it. */
	readonly listener: BucketLimit;
}
export interface RequestLimitsConfig {
	/** Each route class counts on its own: a flood of one leaves the others alone. */
	readonly routes: Readonly<Record<RouteClass, RouteLimits>>;
	/** How many addresses, and how many client IDs, a route class counts. Any more are refused. */
	readonly maxKeys: number;
}

const perMinute = (requests: number): BucketLimit => ({
	burst: requests,
	refillMs: MINUTE_MS / requests,
});
/**
 * One address gets less than the requests that name one client, and those get less than all callers
 * together, so none of them can use up what the next needs.
 */
export const DEFAULT_REQUEST_LIMITS: RequestLimitsConfig = {
	routes: {
		authorize: {
			// 16 a day at most: the owner is asked about 20, and no address may use those up alone. A
			// finished sign-in takes two, one to start it and one to resume it.
			address: { burst: 12, refillMs: 6 * HOUR_MS },
			client: { burst: 30, refillMs: 5 * MINUTE_MS },
			listener: { burst: 60, refillMs: MINUTE_MS },
		},
		token: { address: perMinute(20), client: perMinute(40), listener: perMinute(120) },
		revoke: { address: perMinute(10), client: perMinute(20), listener: perMinute(60) },
		metadata: { address: perMinute(60), client: perMinute(120), listener: perMinute(240) },
		// An open consent page asks for its state 30 times a minute.
		interaction: { address: perMinute(120), client: perMinute(240), listener: perMinute(480) },
		mcp: { address: perMinute(240), client: perMinute(480), listener: perMinute(1_200) },
	},
	// More than the listener limits let anyone fill, however many addresses they use.
	maxKeys: 8_192,
};

export class RequestLimitsError extends Error {
	readonly code = "INVALID_REQUEST_LIMITS";
	constructor() {
		super("Invalid request limits");
	}
}
function whole(value: number, max: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RequestLimitsError();
	return value;
}

/** Holds each bucket as the time it is full again. A key it doesn't hold has a full bucket. */
class Buckets {
	readonly #fullAt = new Map<string, number>();
	readonly #refillMs: number;
	readonly #slackMs: number;
	readonly #maxKeys: number;

	constructor({ burst, refillMs }: BucketLimit, maxKeys: number) {
		this.#refillMs = whole(refillMs, MAX_REFILL_MS);
		this.#slackMs = (whole(burst, MAX_BURST) - 1) * this.#refillMs;
		this.#maxKeys = maxKeys;
	}

	allows(key: string, now: number): boolean {
		const fullAt = this.#fullAt.get(key);
		return fullAt === undefined ? this.#hasRoom(now) : fullAt - now <= this.#slackMs;
	}

	take(key: string, now: number): void {
		this.#fullAt.set(key, Math.max(this.#fullAt.get(key) ?? 0, now) + this.#refillMs);
	}

	/** Drops only full buckets: dropping any other would give its caller a fresh start. */
	#hasRoom(now: number): boolean {
		if (this.#fullAt.size < this.#maxKeys) return true;
		for (const [key, fullAt] of this.#fullAt) if (fullAt <= now) this.#fullAt.delete(key);
		return this.#fullAt.size < this.#maxKeys;
	}
}

export interface Requester {
	/** A hint, since a proxy reports it. Requests without a usable one share a bucket. */
	readonly clientIP: string | undefined;
}
export interface RequestRefusal {
	readonly ok: false;
	/** Enough for any bucket to refill by one. Always the same, or it would tell which was empty. */
	readonly retryAfterSeconds: number;
}
export type Admission = { readonly ok: true } | RequestRefusal;
export interface RequestLimits {
	/**
	 * Call it once per request, when its facts and route are known and before it causes any work: a
	 * document fetched, a sign-in stored, a token checked. A refused request uses nothing up.
	 */
	admit(requester: Requester, routeClass: RouteClass, clientId?: string): Admission;
}

interface Route {
	readonly address: Buckets;
	readonly client: Buckets;
	readonly listener: Buckets;
	readonly refusal: RequestRefusal;
}
function createRoute({ address, client, listener }: RouteLimits, maxKeys: number): Route {
	const slowest = Math.max(address.refillMs, client.refillMs, listener.refillMs);
	return {
		address: new Buckets(address, maxKeys),
		client: new Buckets(client, maxKeys),
		listener: new Buckets(listener, 1),
		refusal: Object.freeze({ ok: false, retryAfterSeconds: Math.ceil(slowest / SECOND_MS) }),
	};
}
function createRoutes(config: RequestLimitsConfig): Record<RouteClass, Route> {
	try {
		const maxKeys = whole(config.maxKeys, MAX_KEYS);
		return Object.fromEntries(
			ROUTE_CLASSES.map((name) => [name, createRoute(config.routes[name], maxKeys)]),
		) as Record<RouteClass, Route>;
	} catch {
		throw new RequestLimitsError();
	}
}

const ADMITTED: Admission = Object.freeze({ ok: true });
const EVERYONE = "everyone";
/** An IPv6 caller usually has a whole /64 to pick addresses from, so that counts as one. */
function addressKey(clientIP: string | undefined): string {
	const ip = parseAddress(clientIP);
	if (ip === undefined) return "unknown";
	return ip.family === 4 || ip.mapped ? `4:${ip.bits & 0xffff_ffffn}` : `6:${ip.bits >> 64n}`;
}
const clientKey = (clientId: string): string =>
	createHash("sha256").update(clientId).digest("base64url");

/** Token buckets in memory, which start full after a restart. */
export function createRequestLimits(config: RequestLimitsConfig, clock: Clock): RequestLimits {
	const routes = createRoutes(config);
	let latest = 0;
	/** Whole milliseconds add up exactly. While the clock fails or goes back, nothing refills. */
	const readClock = (): number => {
		const reading = Math.floor(clock.monotonicMs());
		if (Number.isSafeInteger(reading) && reading > latest) latest = reading;
		return latest;
	};
	return Object.freeze({
		admit(requester: Requester, routeClass: RouteClass, clientId?: string): Admission {
			const { address, client, listener, refusal } = routes[routeClass];
			const now = readClock();
			// First, so that a flood which has emptied it costs no parsing or hashing.
			if (!listener.allows(EVERYONE, now)) return refusal;
			const from = addressKey(requester.clientIP);
			if (!address.allows(from, now)) return refusal;
			const id = clientId === undefined ? undefined : clientKey(clientId);
			if (id !== undefined && !client.allows(id, now)) return refusal;
			listener.take(EVERYONE, now);
			address.take(from, now);
			if (id !== undefined) client.take(id, now);
			return ADMITTED;
		},
	});
}

const TOO_MANY_REQUESTS = JSON.stringify({
	error: "too_many_requests",
	error_description: "Too many requests. Try again later.",
});
export function sendTooManyRequests(response: ServerResponse, refusal: RequestRefusal): void {
	response.writeHead(429, {
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(TOO_MANY_REQUESTS),
		"content-type": "application/json",
		"retry-after": String(refusal.retryAfterSeconds),
		"x-content-type-options": "nosniff",
	});
	response.end(TOO_MANY_REQUESTS);
}
