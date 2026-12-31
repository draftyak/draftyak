import { randomBytes } from "node:crypto";
import { Ulid } from "@draftyak/protocol/scalars";
import type {
	AdminOpHandler,
	AdminOpRegistry,
	AdminOpResult,
	AdminOpRun,
	AuditInput,
	SqlReader,
	SqlTransaction,
	TimerClock,
} from "../../hub/src/index.ts";
import {
	isSiwcClientId,
	SIWC_ANSWER_MAX_BYTES,
	SIWC_ISSUER,
	SIWC_WINDOW_MS,
	type SiwcAuthBase,
	type SiwcAuthContext,
	SiwcAuthError,
	siwcAuthRequest,
	siwcTokenRequest,
	takeSiwcStrayRefreshToken,
} from "./auth-host.ts";
import { buildSiwcAuthorizationUrl, newSiwcAttempt } from "./authorize-url.ts";
import { checkSiwcDescriptor, discoverSiwc, type SiwcEndpoints } from "./discovery.ts";
import { type SiwcJsonWebKey, verifySiwcIdToken } from "./id-token.ts";
import {
	SIWC_BUSY_LINE,
	SIWC_NOT_SIWC_LINE,
	type SiwcInstanceGate,
	type SiwcInstances,
	type SiwcSignInHint,
	type SiwcSignInHints,
} from "./instance-gate.ts";
import { openSiwcListener, type SiwcCallbackResult, type SiwcListener } from "./listener.ts";
import {
	dropRefusedSiwcClient,
	ensureSiwcHostId,
	keepSiwcGrant,
	readSiwcRegistration,
	SIWC_CLIENT_DROPPED,
	type SiwcActor,
	type SiwcAdminOp,
	type SiwcRegistration,
	type SiwcTokenSink,
	siwcActor,
	siwcCallbackClient,
	siwcEnablePlan,
	siwcRegistrationParams,
} from "./registration.ts";
import { type SiwcSignInCode, SiwcSignInError, type SiwcSignInFacts } from "./sign-in-error.ts";

export {
	SIWC_BUSY_LINE,
	SIWC_NOT_SIWC_LINE,
	type SiwcSignInHint,
	type SiwcSignInHints,
} from "./instance-gate.ts";

// The sign-in, run as the ai.credential-connect admin op. Ported from spike S7 (src/auth.ts).

export const SIWC_SIGN_IN_TIMEOUT_MS = 300_000;
export const SIWC_CONNECT_KIND = "ai.credential-connect";
export const SIWC_CONNECTED = "ai.credential.connected";
export const SIWC_CONNECTED_PLAN_OFF = "ai.credential.connected_plan_off";
export const SIWC_CONNECT_DECLINED = "ai.credential.connect_declined";
export const SIWC_CONNECT_ENDED = "ai.credential.connect_ended";

export interface SiwcSignInStore {
	read<T>(work: (db: SqlReader) => T): T;
	write<T>(work: (tx: SqlTransaction) => T): T;
}

export interface SiwcSignInDeps {
	readonly clock: TimerClock;
	readonly store: SiwcSignInStore;
	readonly audit: { append(tx: SqlTransaction, event: AuditInput): void };
	readonly auth: SiwcAuthBase;
	readonly sink: SiwcTokenSink;
	readonly hints: SiwcSignInHints;
	readonly instances: SiwcInstances;
	readonly gate: SiwcInstanceGate;
	readonly callbackPort?: number;
}

export interface SiwcSignInRequest {
	readonly op: string;
	readonly instance: string;
	readonly actor: SiwcActor;
	readonly expect?: { readonly enablePlan: boolean; readonly account: string | null };
}

export type SiwcSignInOutcome =
	| { readonly kind: "signed-in"; readonly planUsage: "on" | "off" }
	| { readonly kind: "declined" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "timeout" }
	| { readonly kind: "refused"; readonly code: SiwcSignInCode };

export interface SiwcSignInStarted {
	readonly op: string;
	readonly instance: string;
	readonly enablePlan: boolean;
	readonly authorizationUrl: string;
	readonly expiresAt: number;
	remainingMs(): number;
	readonly outcome: Promise<SiwcSignInOutcome>;
	cancel(): void;
}

export type SiwcSignInFlow =
	| {
			readonly state: "open";
			readonly authorizationUrl: string;
			readonly expiresAt: number;
			remainingMs(): number;
			readonly actor: SiwcActor;
			readonly enablePlan: boolean;
	  }
	| { readonly state: "exchanging" }
	| { readonly state: "closed" }
	| { readonly state: "port-in-use" };

export interface SiwcInstanceFacts {
	readonly account: string | null;
	readonly enablePlan: boolean;
}

export interface SiwcSignIn {
	start(request: SiwcSignInRequest, options?: { signal?: AbortSignal }): Promise<SiwcSignInStarted>;
	flow(op: string): SiwcSignInFlow | undefined;
	/** Who approved the op, from its start until `flow` forgets it. */
	actor(op: string): SiwcActor | undefined;
	facts(instance: string): SiwcInstanceFacts | undefined;
	close(): void;
	/** Resolves once every revocation the sign-in started has ended. */
	settled(): Promise<void>;
}

const MARKERS_MAX = 8;
const MARKER_MS = 600_000;
const KEYS_MAX = 64;
// The errors of a callback that refuse the client which the authorization address named.
const CLIENT_REFUSED: readonly string[] = ["unauthorized_client", "invalid_client"];
const LINE = /^[\x20-\x7e]{1,8192}$/;
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DETAILS: ReadonlyMap<string, string> = new Map([
	["host ID differs from the saved one", "host ID differs"],
	["registration incomplete", "registration incomplete"],
	["the callback named another client", "another client"],
	["another ChatGPT account signed in", "another account"],
	["token: refused", "token refused"],
	["token: answer incomplete", "token response incomplete"],
	["redirect", "redirect"],
	["status", "unavailable"],
	["network", "unavailable"],
	["timeout", "timeout"],
	["aborted", "aborted"],
	["too large", "too large"],
	["encoding", "malformed"],
	["url", "malformed"],
	["call", "malformed"],
]);

const SUBJECT = /^[!-~]{1,255}$/;
const KEPT_GRANTS =
	"SELECT client_id, subject FROM main.siwc_registrations WHERE sign_in = 'signed-in' AND client_id IS NOT NULL AND credential_id IS NOT NULL";

const isUlid = (value: unknown): value is string => Ulid.safeParse(value).success;
const ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;

/** The client and account of a signed-in grant that an instance keeps. */
interface KeptGrant {
	readonly client: string;
	readonly subject: string;
}

// Every instance's signed-in grant, by its own read: the list read refuses all rows when one is
// malformed. Undefined when a row is outside its forms.
function keptGrants(db: SqlReader): readonly KeptGrant[] | undefined {
	const kept: KeptGrant[] = [];
	for (const { client_id: client, subject } of db.all<Record<string, unknown>>(KEPT_GRANTS)) {
		if (!isSiwcClientId(client) || typeof subject !== "string" || !SUBJECT.test(subject))
			return undefined;
		kept.push(Object.freeze({ client, subject }));
	}
	return Object.freeze(kept);
}

// While any instance keeps a signed-in grant of the exchanged client, a refusal sends nothing, as
// one revocation may end every grant of a client and account; only a verified ID token naming an
// account none of them keeps lets it go. A row the read couldn't take holds every revocation back.
const revocable = (
	kept: readonly KeptGrant[] | undefined,
	client: string,
	subject: string | undefined,
): boolean =>
	kept !== undefined &&
	(kept.every((grant) => grant.client !== client) ||
		(subject !== undefined && kept.every((grant) => grant.subject !== subject)));

// The start options' signal, read once, brand-checked and followed by a fresh native signal. The
// follower still reads the signal's internal aborted slot on each aborted read, so start() reads
// it only inside its try, with the flow already in live. Undefined for options that are refused,
// as when the signal isn't an own data member.
function followed(options: unknown): { readonly signal?: AbortSignal } | undefined {
	try {
		if (typeof options !== "object" || options === null) return undefined;
		const given = Object.getOwnPropertyDescriptor(options, "signal");
		if (given === undefined && Reflect.has(options, "signal")) return undefined;
		if (given !== undefined && !Object.hasOwn(given, "value")) return undefined;
		const signal: unknown = given?.value;
		if (signal === undefined) return {};
		if (typeof signal !== "object" || signal === null) return undefined;
		if (typeof ABORTED?.call(signal) !== "boolean") return undefined;
		return { signal: AbortSignal.any([signal as AbortSignal]) };
	} catch {
		return undefined;
	}
}

const failed = (detail?: string): SiwcSignInError =>
	new SiwcSignInError("SIGN_IN_FAILED", detail === undefined ? {} : { detail });

function newUlid(now: number): string {
	const bytes = randomBytes(16);
	bytes.writeUIntBE(Math.max(0, Math.min(Math.floor(now), 0xffff_ffff_ffff)), 0, 6);
	let value = BigInt(`0x${bytes.toString("hex")}`);
	let id = "";
	for (let at = 0; at < 26; at++) {
		id = `${ULID_ALPHABET[Number(value & 31n)]}${id}`;
		value >>= 5n;
	}
	return id;
}

/** M7.S1's answer facts with its detail turned into the sign-in's; unknown details are dropped. */
export function siwcAnswerFacts(error: SiwcAuthError): SiwcSignInFacts {
	const { status, apiCode, requestId, detail } = error.facts;
	const mapped =
		typeof detail !== "string"
			? undefined
			: detail.startsWith("descriptor: ")
				? "descriptor differs"
				: detail.startsWith("discovery: ")
					? "discovery"
					: DETAILS.get(detail);
	return Object.freeze({
		...(status !== undefined && { status }),
		...(apiCode !== undefined && { apiCode }),
		...(requestId !== undefined && { requestId }),
		...(mapped !== undefined && { detail: mapped }),
	});
}

function signInError(error: unknown): SiwcSignInError {
	if (error instanceof SiwcSignInError) return error;
	if (error instanceof SiwcAuthError)
		return new SiwcSignInError(
			error.code === "INVALID_CLIENT" ? "INVALID_CLIENT" : "SIGN_IN_FAILED",
			siwcAnswerFacts(error),
		);
	return failed();
}

/** The issuer's key set: one GET, a 200 with 1-64 keys; anything else is 'jwks unavailable'. */
export async function fetchSiwcJwks(
	jwksUri: string,
	context: SiwcAuthContext,
): Promise<readonly SiwcJsonWebKey[]> {
	const unavailable = (): SiwcSignInError =>
		new SiwcSignInError("ID_TOKEN_INVALID", { detail: "jwks unavailable" });
	let json: unknown;
	try {
		const answer = await siwcAuthRequest(
			{ method: "GET", url: jwksUri, maxBytes: SIWC_ANSWER_MAX_BYTES },
			context,
		);
		if (answer.status !== 200) throw unavailable();
		json = answer.json;
	} catch {
		throw unavailable();
	}
	if (typeof json !== "object" || json === null || Array.isArray(json)) throw unavailable();
	const keys: unknown = Object.hasOwn(json, "keys") ? (json as { keys: unknown }).keys : undefined;
	if (!Array.isArray(keys) || keys.length < 1 || keys.length > KEYS_MAX) throw unavailable();
	if (!keys.every((key) => typeof key === "object" && key !== null && !Array.isArray(key)))
		throw unavailable();
	return Object.freeze([...(keys as SiwcJsonWebKey[])]);
}

const START_LINE = "Open this address in a browser on this computer to sign in with ChatGPT:";
const PLAN_LINE = "Open this address in a browser on this computer to turn on ChatGPT plan usage:";
const CLOSES_LINE = "The sign-in closes in 5 minutes.";
const DEVICE_LINE = "The sign-in is open in the DraftYak app.";
const FAILED_LINE = "The sign-in failed. Nothing was kept.";
const OUTCOME_LINES = {
	on: "Signed in with ChatGPT. ChatGPT plan usage is on.",
	off: "Signed in with ChatGPT. ChatGPT plan usage is off.",
	declined: "ChatGPT gave no access, so the sign-in was declined. Sign in again to use ChatGPT.",
	cancelled: "The sign-in was cancelled. Nothing changed.",
	timeout: "The sign-in closed after 5 minutes. Nothing changed.",
} as const;
const REFUSAL_LINES: Readonly<Partial<Record<SiwcSignInCode, string>>> = Object.freeze({
	INSTANCE_UNKNOWN: SIWC_NOT_SIWC_LINE,
	SIGN_IN_BUSY: SIWC_BUSY_LINE,
	PORT_IN_USE:
		"Another program is using port 1455 on this computer, so the sign-in can't start. Close it and try again.",
	INVALID_CLIENT:
		"ChatGPT no longer accepts DraftYak's registration. Sign in again to register anew.",
	ACTOR_MISMATCH: "Only the device that asked can run this sign-in. Nothing changed.",
	SIGN_IN_STALE: "The sign-in changed since it was reviewed. Review it again. Nothing changed.",
});

const isStarted = (event: unknown): event is SiwcSignInStarted =>
	typeof event === "object" && event !== null && "authorizationUrl" in event;

/** The fixed lines for a start, an outcome or a refusal; only a CLI start shows the URL. */
export function siwcSignInLines(
	event: SiwcSignInStarted | SiwcSignInOutcome | SiwcSignInError,
	actor?: SiwcActor,
): readonly string[] {
	let lines: string[];
	if (event instanceof SiwcSignInError) lines = [REFUSAL_LINES[event.code] ?? FAILED_LINE];
	else if (isStarted(event))
		lines =
			actor?.kind === "cli"
				? [event.enablePlan ? PLAN_LINE : START_LINE, event.authorizationUrl, CLOSES_LINE]
				: [DEVICE_LINE];
	else if (event.kind === "signed-in") lines = [OUTCOME_LINES[event.planUsage]];
	else if (event.kind === "refused") lines = [REFUSAL_LINES[event.code] ?? FAILED_LINE];
	else lines = [OUTCOME_LINES[event.kind]];
	const checked = lines.filter((line) => LINE.test(line)).slice(0, 8);
	return Object.freeze(checked.length === lines.length ? checked : [FAILED_LINE]);
}

interface Live {
	readonly op: string;
	readonly actor: SiwcActor;
	enablePlan: boolean;
	readonly controller: AbortController;
	state: "starting" | "open" | "exchanging";
	listener?: SiwcListener;
	authorizationUrl?: string;
}

interface Marker {
	readonly op: string;
	readonly actor: SiwcActor;
	readonly state: "closed" | "port-in-use";
	readonly at: number;
}

export function createSiwcSignIn(deps: SiwcSignInDeps): SiwcSignIn {
	if (SIWC_SIGN_IN_TIMEOUT_MS > SIWC_WINDOW_MS) throw new TypeError("Sign-in window too long");
	const { clock, store, audit, auth, sink, hints, instances, gate } = deps;
	const callbackPort = deps.callbackPort ?? 1455;
	const live = new Map<string, Live>();
	const markers: Marker[] = [];
	let running = false;
	let closed = false;
	const shutdown = new AbortController();
	const jobs = new Set<Promise<void>>();

	// One detached attempt to revoke a grant this sign-in obtained and didn't keep.
	const revokeUnkept = (endpoints: SiwcEndpoints, token: string, clientId: string): void => {
		if (closed) return;
		const form: readonly (readonly [string, string])[] = [
			["token", token],
			["token_type_hint", "refresh_token"],
			["client_id", clientId],
		];
		const job: Promise<void> = siwcAuthRequest(
			{ method: "POST", url: endpoints.revocation, form, maxBytes: SIWC_ANSWER_MAX_BYTES },
			{ ...auth, signal: shutdown.signal },
		)
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => jobs.delete(job));
		jobs.add(job);
	};
	const settled = async (): Promise<void> => {
		while (jobs.size > 0) await Promise.all(jobs);
	};

	const mark = ({ op, actor }: Pick<Live, "op" | "actor">, state: Marker["state"]): void => {
		const index = markers.findIndex((marker) => marker.op === op);
		if (index !== -1) markers.splice(index, 1);
		markers.push(Object.freeze({ op, actor, state, at: clock.monotonicMs() }));
		while (markers.length > MARKERS_MAX) markers.shift();
	};
	const marked = (op: string): Marker | undefined => {
		const now = clock.monotonicMs();
		return markers.find((entry) => entry.op === op && now - entry.at < MARKER_MS);
	};

	const event = (
		action: string,
		actor: SiwcActor,
		refs: Readonly<Record<string, string>>,
	): AuditInput =>
		Object.freeze({
			id: newUlid(clock.wallMs()),
			at: clock.wallMs(),
			action,
			actor: Object.freeze({ ...actor }),
			refs: Object.freeze({ ...refs }),
		}) as AuditInput;

	// Every ending after the gate but a kept grant: one write, with the drop when one is due.
	const ended = (
		request: { op: string; instance: string },
		actor: SiwcActor,
		drop?: string,
	): void => {
		try {
			store.write((tx) => {
				if (drop !== undefined && dropRefusedSiwcClient(tx, request.instance, drop)) {
					const row = readSiwcRegistration(tx, request.instance);
					audit.append(
						tx,
						event(SIWC_CLIENT_DROPPED, actor, {
							provider: request.instance,
							op: request.op,
							...(row?.credential ? { credential: row.credential } : {}),
						}),
					);
				}
				audit.append(
					tx,
					event(SIWC_CONNECT_ENDED, actor, { provider: request.instance, op: request.op }),
				);
			});
		} catch {
			// The ending is best effort: nothing it records is needed for the next sign-in.
		}
	};

	async function exchange(
		request: { op: string; instance: string },
		flow: Live,
		context: SiwcAuthContext,
		setup: {
			readonly listener: SiwcListener;
			readonly endpoints: SiwcEndpoints;
			readonly saved: SiwcRegistration | undefined;
			readonly grants: readonly KeptGrant[] | undefined;
			readonly hostId: string;
			readonly attempt: ReturnType<typeof newSiwcAttempt>;
		},
	): Promise<{ readonly outcome: SiwcSignInOutcome; readonly drop?: string }> {
		const { listener, endpoints, saved, grants, hostId, attempt } = setup;
		const signal = flow.controller.signal;
		// The verified ID token's subject.
		let subject: string | undefined;
		let clientId: string | undefined;
		// The answer's refresh token, held until the grant is kept.
		let unkept: { readonly token: string; readonly client: string } | undefined;
		try {
			let callback: SiwcCallbackResult;
			try {
				callback = await listener.result;
			} catch (error) {
				const detail = error instanceof SiwcSignInError ? error.facts.detail : undefined;
				if (detail === "timeout") return { outcome: { kind: "timeout" } };
				if (signal.aborted || detail === "aborted" || detail === "closed")
					return { outcome: { kind: "cancelled" } };
				throw error;
			}
			const mixedUp = callback.issuer !== undefined && callback.issuer !== SIWC_ISSUER;
			if (callback.kind === "error") {
				if (callback.error === "access_denied") return { outcome: { kind: "cancelled" } };
				// Only this issuer can refuse the saved client; a registration names none to drop.
				if (!mixedUp && saved?.clientId && CLIENT_REFUSED.includes(callback.error)) {
					clientId = saved.clientId;
					throw new SiwcSignInError("INVALID_CLIENT");
				}
				throw failed("malformed");
			}
			if (mixedUp) throw failed("issuer mix-up");
			clientId = siwcCallbackClient(saved, callback.clientId);
			flow.state = "exchanging";
			// A revocation still in flight, here or for a saved sign-in, could end the grant this
			// exchange obtains.
			if (!signal.aborted) {
				const aborted = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([Promise.all([settled(), hints.settled()]), aborted.promise]);
			}
			const answer = await siwcTokenRequest(
				endpoints.token,
				{
					grantType: "authorization_code",
					clientId,
					code: callback.code,
					codeVerifier: attempt.verifier,
					redirectUri: listener.redirectUri,
				},
				context,
			);
			if (answer.refreshToken !== undefined)
				unkept = { token: answer.refreshToken, client: clientId };
			if (answer.idToken === undefined) throw failed("token response incomplete");
			const issued = clientId;
			const identity = await verifySiwcIdToken(answer.idToken, {
				issuer: SIWC_ISSUER,
				clientId: issued,
				nonce: attempt.nonce,
				nowMs: clock.wallMs(),
				keys: () => fetchSiwcJwks(endpoints.jwks, context),
			});
			subject = identity.subject;
			if (signal.aborted) return { outcome: { kind: "cancelled" } };
			const idTokenHint = answer.idToken;
			const stored = store.write((tx) => {
				const kept = keepSiwcGrant(tx, sink, {
					instance: request.instance,
					hostId,
					clientId: issued,
					identity,
					idTokenHint,
					actor: flow.actor,
					endpoints,
					answer,
				});
				const action =
					kept.signIn === "declined"
						? SIWC_CONNECT_DECLINED
						: kept.planUsage === "on"
							? SIWC_CONNECTED
							: SIWC_CONNECTED_PLAN_OFF;
				audit.append(
					tx,
					event(action, flow.actor, {
						provider: request.instance,
						op: request.op,
						...(kept.credential ? { credential: kept.credential } : {}),
					}),
				);
				return kept;
			});
			unkept = undefined;
			return {
				outcome:
					stored.signIn === "declined"
						? { kind: "declined" }
						: { kind: "signed-in", planUsage: stored.planUsage },
			};
		} catch (error) {
			// An answer that broke a rule can still hold a grant.
			const stray = takeSiwcStrayRefreshToken(error);
			if (stray !== undefined && clientId !== undefined)
				unkept = { token: stray, client: clientId };
			if (signal.aborted) return { outcome: { kind: "cancelled" } };
			const refusal = signInError(error);
			return {
				outcome: { kind: "refused", code: refusal.code },
				...(refusal.code === "INVALID_CLIENT" && clientId !== undefined && { drop: clientId }),
			};
		} finally {
			// Every exit but a kept grant revokes the held token once, as revocable() allows.
			if (unkept !== undefined && revocable(grants, unkept.client, subject))
				revokeUnkept(endpoints, unkept.token, unkept.client);
		}
	}

	async function start(
		request: SiwcSignInRequest,
		options: { signal?: AbortSignal } = {},
	): Promise<SiwcSignInStarted> {
		if (closed) throw failed("closed");
		const { op, instance, actor, expect } = request ?? ({} as SiwcSignInRequest);
		const caller = followed(options);
		if (!isUlid(op) || !isUlid(instance) || caller === undefined) throw failed("malformed");
		const info = instances.describe(instance);
		if (info === undefined) throw new SiwcSignInError("INSTANCE_UNKNOWN");
		try {
			checkSiwcDescriptor(info.auth);
		} catch {
			throw failed("descriptor differs");
		}
		// The op ends here, so its approver hears that it has ended and not that there is none.
		const busy = (): SiwcSignInError => {
			mark({ op, actor }, "closed");
			return new SiwcSignInError("SIGN_IN_BUSY");
		};
		if (running) throw busy();
		const release = gate.enter(instance, "sign-in");
		if (release === undefined) throw busy();
		running = true;
		const controller = new AbortController();
		const outer = caller.signal;
		const stop = (): void => controller.abort();
		const flow: Live = { op, actor, enablePlan: false, controller, state: "starting" };
		let listener: SiwcListener | undefined;
		const finish = (state: Marker["state"]): void => {
			running = false;
			release();
			outer?.removeEventListener("abort", stop);
			listener?.close();
			live.delete(op);
			mark(flow, state);
		};
		const context: SiwcAuthContext = { ...auth, signal: controller.signal };
		try {
			live.set(op, flow);
			if (outer?.aborted) controller.abort();
			else outer?.addEventListener("abort", stop, { once: true });
			const { saved, grants, hostId } = store.write((tx) => {
				const row = readSiwcRegistration(tx, instance);
				const id = ensureSiwcHostId(tx);
				if (row !== undefined && row.hostId !== id) throw failed("host ID differs");
				return { saved: row, grants: keptGrants(tx), hostId: id };
			});
			const enablePlan = siwcEnablePlan(saved);
			if (
				expect !== undefined &&
				(expect.enablePlan !== enablePlan || expect.account !== (saved?.account ?? null))
			)
				throw new SiwcSignInError("SIGN_IN_STALE");
			let hint: SiwcSignInHint | null = null;
			if (actor.kind === "device" && saved?.clientId) {
				try {
					hint = await hints.signInHint(instance, controller.signal);
				} catch {
					throw failed(controller.signal.aborted ? "aborted" : "unavailable");
				}
				if (hint !== null && hint.clientId !== saved.clientId) hint = null;
			}
			if (controller.signal.aborted) throw failed("aborted");
			const attempt = newSiwcAttempt();
			listener = await openSiwcListener({
				state: attempt.state,
				clock,
				port: callbackPort,
				timeoutMs: SIWC_SIGN_IN_TIMEOUT_MS,
				signal: controller.signal,
			});
			const endpoints = await discoverSiwc(context);
			const authorizationUrl = buildSiwcAuthorizationUrl({
				endpoint: endpoints.authorization,
				registration: siwcRegistrationParams(
					hostId,
					saved,
					hint === null ? undefined : { idTokenHint: hint.idTokenHint },
				),
				redirectUri: listener.redirectUri,
				attempt,
				prompt: enablePlan,
			});
			const opened = listener;
			flow.enablePlan = enablePlan;
			flow.state = "open";
			flow.listener = opened;
			flow.authorizationUrl = authorizationUrl;
			const outcome = exchange({ op, instance }, flow, context, {
				listener: opened,
				endpoints,
				saved,
				grants,
				hostId,
				attempt,
			})
				.catch(() => ({ outcome: { kind: "refused" as const, code: "SIGN_IN_FAILED" as const } }))
				.then(({ outcome: result, ...rest }: { outcome: SiwcSignInOutcome; drop?: string }) => {
					if (result.kind !== "signed-in" && result.kind !== "declined")
						ended({ op, instance }, actor, rest.drop);
					finish("closed");
					return Object.freeze(result);
				});
			return Object.freeze({
				op,
				instance,
				enablePlan,
				authorizationUrl,
				expiresAt: opened.expiresAt,
				remainingMs: () => opened.remainingMs(),
				outcome,
				cancel: () => controller.abort(),
			});
		} catch (error) {
			const refusal = controller.signal.aborted ? failed("aborted") : signInError(error);
			ended({ op, instance }, actor);
			finish(refusal.code === "PORT_IN_USE" ? "port-in-use" : "closed");
			throw refusal;
		}
	}

	return Object.freeze({
		start,
		flow(op: string): SiwcSignInFlow | undefined {
			if (!isUlid(op)) return undefined;
			const running = live.get(op);
			if (running?.state === "open" && running.listener && running.authorizationUrl) {
				const listener = running.listener;
				return Object.freeze({
					state: "open" as const,
					authorizationUrl: running.authorizationUrl,
					expiresAt: listener.expiresAt,
					remainingMs: () => listener.remainingMs(),
					actor: running.actor,
					enablePlan: running.enablePlan,
				});
			}
			if (running?.state === "exchanging") return Object.freeze({ state: "exchanging" as const });
			if (running !== undefined) return undefined;
			const marker = marked(op);
			return marker === undefined ? undefined : Object.freeze({ state: marker.state });
		},
		actor(op: string): SiwcActor | undefined {
			return isUlid(op) ? (live.get(op) ?? marked(op))?.actor : undefined;
		},
		facts(instance: string): SiwcInstanceFacts | undefined {
			if (!isUlid(instance)) return undefined;
			const saved = store.read((db) => readSiwcRegistration(db, instance));
			return Object.freeze({ account: saved?.account ?? null, enablePlan: siwcEnablePlan(saved) });
		},
		close(): void {
			if (closed) return;
			closed = true;
			shutdown.abort();
			for (const flow of live.values()) flow.controller.abort();
		},
		settled,
	});
}

const doneWith = (result: AdminOpResult): AdminOpRun =>
	Object.freeze({ notices: Object.freeze([]), done: Promise.resolve(Object.freeze(result)) });

// Not the runner's own CANCELLED, which says that no handler ran.
function resultOf(outcome: SiwcSignInOutcome): AdminOpResult {
	const notices = siwcSignInLines(outcome);
	if (outcome.kind === "signed-in" || outcome.kind === "declined")
		return { ok: true, ownerAction: false, notices };
	const code =
		outcome.kind === "cancelled"
			? "SIGN_IN_CANCELLED"
			: outcome.kind === "timeout"
				? "TIMEOUT"
				: outcome.code;
	return { ok: false, code, notices };
}

/** Registers the sign-in as the connect admin op on the registry it is given. */
export function registerSiwcSignIn(hooks: AdminOpRegistry, signIn: SiwcSignIn): void {
	const handler: AdminOpHandler = async (op: SiwcAdminOp, context): Promise<AdminOpRun> => {
		const refused = (error: SiwcSignInError): AdminOpRun =>
			doneWith({ ok: false, code: error.code, notices: siwcSignInLines(error) });
		try {
			const ids = op?.ids;
			if (
				op?.kind !== SIWC_CONNECT_KIND ||
				!Array.isArray(ids) ||
				ids.length !== 1 ||
				!isUlid(ids[0])
			)
				return refused(failed("malformed"));
			const actor = siwcActor(op.approval);
			if (actor === undefined) return refused(new SiwcSignInError("ACTOR_MISMATCH"));
			// What the device reviewed is what connect-subject.ts built.
			const expect = op.approval?.subject as SiwcSignInRequest["expect"];
			const started = await signIn.start(
				{ op: op.id, instance: ids[0], actor, ...(expect && { expect }) },
				{ signal: context?.signal },
			);
			return Object.freeze({
				notices: siwcSignInLines(started, actor),
				done: started.outcome.then(
					(outcome) => Object.freeze(resultOf(outcome)),
					() => Object.freeze(resultOf({ kind: "refused", code: "SIGN_IN_FAILED" })),
				),
			});
		} catch (error) {
			return refused(signInError(error));
		}
	};
	hooks.registerAdminOp(SIWC_CONNECT_KIND, handler);
}
