import { addAbortListener } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request } from "node:https";
import type { HeaderList } from "@draftyak/protocol/hash";
import { HOST_MAX_ACTIVE_REQUESTS, HOST_MAX_HEADER_BYTES } from "@draftyak/protocol/host-channel";
import { parseStrict } from "@draftyak/protocol/jcs";
import { type CredentialRefresh, CredentialVault } from "../../credentials/vault.ts";
import { MAX_WAIT_MS, systemClock, type TimerClock, withDeadline } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import { type BrokerDateSample, observeBrokerDate } from "../../outbox/scheduler-rules.ts";
import {
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type EgressPolicy,
	resolveEgressAnswers,
	validateEgressAnswers,
} from "../../plugins/broker/network/index.ts";
import { HubStore, type SqlTransaction } from "../../store/store.ts";
import type { GmailUnitBudget } from "./quota.ts";
import { gmailErrorDetails, gmailRetryAt, isGmailRateLimit } from "./send-outcome.ts";

export const GMAIL_SEARCH_PAGE = 100;
const HOST = "gmail.googleapis.com";
const BASE = "/gmail/v1/users/me";
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,256}$/;
const PAGE_TOKEN = /^[!-~]{1,1024}$/;
const METADATA_BYTES = 1_048_576;
const THREAD_BYTES = 4 * 1_048_576;
const FULL_BYTES = 8 * 1_048_576;
const HEADERS = "id,threadId,labelIds,internalDate,payload(headers(name,value)";
const PART = "mimeType,filename,body(data)";

/** The only requests the hub itself makes to Gmail besides an approved send. */
export type GmailReadRequest =
	| { readonly kind: "profile" }
	| { readonly kind: "message"; readonly id: string; readonly format: "metadata" | "full" }
	| { readonly kind: "thread"; readonly id: string }
	| { readonly kind: "search"; readonly query: string; readonly pageToken?: string };
/** "claim" reads decide a waiting send, so other work can never use up their share. */
export type GmailReadPurpose = "claim" | "background";
export interface GmailReadOptions {
	readonly purpose: GmailReadPurpose;
	/** Binds the answer's Date to the scheduler's read. */
	readonly readId?: string;
	readonly refreshAheadMs?: number;
	readonly timeoutMs?: number;
}
export type GmailReadFailure =
	| "auth"
	| "malformed"
	| "not_found"
	| "quota"
	| "rejected"
	| "unavailable";
export type GmailReadResult =
	| { readonly ok: true; readonly json: unknown; readonly date: BrokerDateSample | null }
	| { readonly ok: false; readonly failure: GmailReadFailure; readonly retryAt?: number };
export interface GmailReader {
	read(
		accountId: string,
		read: GmailReadRequest,
		signal: AbortSignal,
		options: GmailReadOptions,
	): Promise<GmailReadResult>;
	close(): void;
	/** Refuses new reads and resolves once every started one has ended. */
	drain(): Promise<void>;
}
interface Plan {
	readonly path: string;
	readonly units: number;
	readonly maxBytes: number;
}
interface Answer {
	readonly status: number;
	readonly headers: HeaderList;
	readonly date: BrokerDateSample | null;
	readonly body: Buffer;
}

const refused = (): Error => new Error("Gmail read unavailable");
const failure = (kind: GmailReadFailure, retryAt?: number): GmailReadResult =>
	Object.freeze({ ok: false, failure: kind, ...(retryAt === undefined ? {} : { retryAt }) });
const useCredential = CredentialVault.prototype.withCredential,
	describeBinding = CredentialVault.prototype.describeBindingInTransaction,
	writeStore = HubStore.prototype.write;

export function planGmailRead(read: GmailReadRequest): Plan {
	const target = (path: string, query: Record<string, string>, units: number, maxBytes: number) =>
		Object.freeze({ path: `${BASE}${path}?${new URLSearchParams(query)}`, units, maxBytes });
	switch (read.kind) {
		case "profile":
			return Object.freeze({ path: `${BASE}/profile`, units: 1, maxBytes: METADATA_BYTES });
		case "message": {
			if (!PROVIDER_ID.test(read.id)) throw refused();
			const query = new URLSearchParams({ format: read.format });
			if (read.format === "metadata")
				for (const name of ["Message-ID", "To", "Cc", "Subject"])
					query.append("metadataHeaders", name);
			query.append(
				"fields",
				read.format === "metadata"
					? `${HEADERS})`
					: `${HEADERS},${PART},parts(${PART},parts(${PART},parts(${PART}))))`,
			);
			return Object.freeze({
				path: `${BASE}/messages/${read.id}?${query}`,
				units: 5,
				maxBytes: read.format === "full" ? FULL_BYTES : METADATA_BYTES,
			});
		}
		case "thread":
			if (!PROVIDER_ID.test(read.id)) throw refused();
			return target(
				`/threads/${read.id}`,
				{
					format: "metadata",
					metadataHeaders: "From",
					fields: "id,messages(id,threadId,labelIds,internalDate,payload(headers(name,value)))",
				},
				10,
				THREAD_BYTES,
			);
		case "search":
			if (
				read.query.length < 1 ||
				read.query.length > 1_500 ||
				(read.pageToken !== undefined && !PAGE_TOKEN.test(read.pageToken))
			)
				throw refused();
			return target(
				"/messages",
				{
					q: read.query,
					maxResults: String(GMAIL_SEARCH_PAGE),
					fields: "messages(id,threadId),nextPageToken",
					...(read.pageToken === undefined ? {} : { pageToken: read.pageToken }),
				},
				5,
				METADATA_BYTES,
			);
	}
}

/**
 * The hub's own bounded Gmail reads. They use the account's credential, the pinned network path
 * and the shared unit budget, and they never retry by themselves.
 */
export function createGmailReader(options: {
	readonly store: HubStore;
	readonly vault: CredentialVault;
	readonly refresh: CredentialRefresh;
	readonly networkPolicy: EgressPolicy;
	readonly budget: GmailUnitBudget;
	readonly clock?: TimerClock;
}): GmailReader {
	const { store, vault, refresh, budget } = options,
		policy = captureEgressPolicy(options.networkPolicy),
		clock = options.clock ?? systemClock,
		stop = new AbortController(),
		active = new Set<Promise<unknown>>();
	if (policy.allowLocal) throw refused();

	async function run(
		accountId: string,
		plan: Plan,
		readId: string,
		refreshAheadMs: number | undefined,
		signal: AbortSignal,
	): Promise<GmailReadResult> {
		const owner = { ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" } as const;
		const current = (): string | undefined => {
			try {
				return writeStore.call(
					store,
					(tx: SqlTransaction) => describeBinding.call(vault, tx, owner).reference,
				) as string;
			} catch {
				return undefined;
			}
		};
		const reference = current();
		if (reference === undefined) return failure("auth");
		const pin = validateEgressAnswers(
			await resolveEgressAnswers(HOST, 443, policy, signal),
			policy,
		);
		signal.throwIfAborted();
		let answer: Answer;
		try {
			answer = (await useCredential.call(
				vault,
				reference,
				owner,
				{
					requestClass: "read",
					refresh,
					signal,
					...(refreshAheadMs === undefined ? {} : { refreshAheadMs }),
				},
				async (value, use) => {
					if (value.kind !== "gmail-oauth" || use.reference !== reference) throw refused();
					const key = value.accessToken;
					if (!key || key.length > 8_192 || !/^[!-~]+$/.test(key)) throw refused();
					return fetchPinned(plan, pin, policy, key, AbortSignal.any([signal, use.signal]), {
						clock,
						readId,
						accountId,
					});
				},
			)) as Answer;
		} catch {
			signal.throwIfAborted();
			// A sign-in Google has ended is gone here; anything else may work again later.
			return failure(current() === reference ? "unavailable" : "auth");
		}
		const { status, headers, date, body } = answer;
		if (status < 300) {
			try {
				return Object.freeze({ ok: true as const, json: parseStrict(body), date });
			} catch {
				return failure("malformed");
			}
		}
		if (status >= 500) return failure("unavailable");
		const { messages, reasons } = gmailErrorDetails(body);
		if (isGmailRateLimit(status, reasons))
			return failure("quota", gmailRetryAt(messages, headers, clock.wallMs()));
		if (status === 401 || status === 403) return failure("auth");
		return failure(status === 404 ? "not_found" : "rejected");
	}

	const drain = async (): Promise<void> => {
		stop.abort();
		await Promise.allSettled([...active]);
	};
	return Object.freeze({
		async read(
			accountId: string,
			read: GmailReadRequest,
			signal: AbortSignal,
			readOptions: GmailReadOptions,
		): Promise<GmailReadResult> {
			const { purpose, refreshAheadMs, readId = newId(clock.wallMs()) } = readOptions,
				timeoutMs = Math.min(readOptions.timeoutMs ?? MAX_WAIT_MS, MAX_WAIT_MS);
			let plan: Plan;
			try {
				plan = planGmailRead(read);
			} catch {
				return failure("rejected");
			}
			if (stop.signal.aborted || active.size >= HOST_MAX_ACTIVE_REQUESTS)
				return failure("unavailable");
			const granted = budget.take(accountId, plan.units, purpose);
			if (!granted.ok) return failure("quota", clock.wallMs() + granted.retryInMs);
			const work = withDeadline(
				clock,
				timeoutMs,
				(deadline) => run(accountId, plan, readId, refreshAheadMs, deadline),
				AbortSignal.any([signal, stop.signal]),
			);
			active.add(work);
			try {
				const result = await work;
				return result.ok ? result.value : failure("unavailable");
			} finally {
				active.delete(work);
			}
		},
		close: () => stop.abort(),
		drain,
	});
}

function fetchPinned(
	plan: Plan,
	pin: Parameters<typeof createPinnedHttpsConnection>[2],
	policy: EgressPolicy,
	key: string,
	signal: AbortSignal,
	source: { readonly clock: TimerClock; readonly readId: string; readonly accountId: string },
): Promise<Answer> {
	const connection = createPinnedHttpsConnection(HOST, 443, pin, policy),
		{ clock, readId, accountId } = source;
	return new Promise((resolve, reject) => {
		let req: ClientRequest | undefined,
			incoming: IncomingMessage | undefined,
			settled = false,
			sent: { wall: number; mono: number } | undefined,
			length = 0,
			tail: Buffer = Buffer.alloc(0);
		const chunks: Buffer[] = [],
			keyBytes = Buffer.from(key, "ascii");
		const finish = (result?: Answer): void => {
			if (settled) return;
			settled = true;
			listener[Symbol.dispose]();
			incoming?.destroy();
			req?.destroy();
			connection.destroy();
			for (const chunk of chunks) chunk.fill(0);
			tail.fill(0);
			keyBytes.fill(0);
			if (result) resolve(result);
			else reject(refused());
		};
		const fail = (): void => finish(),
			listener = addAbortListener(signal, fail);
		try {
			signal.throwIfAborted();
			req = request({
				...connection.options,
				method: "GET",
				path: plan.path,
				headers: { ...connection.options.headers },
			});
			req.once("error", fail);
			req.once("close", fail);
			req.once("upgrade", (_response, socket) => {
				socket.destroy();
				fail();
			});
			connection.guard(
				req,
				() => settled || signal.aborted,
				() => {
					if (settled || !req) return fail();
					try {
						req.setHeader("authorization", `Bearer ${key}`);
						req.setHeader("accept", "application/json");
						req.setHeader("accept-encoding", "identity");
						sent = { wall: clock.wallMs(), mono: clock.monotonicMs() };
						req.end();
					} catch {
						fail();
					}
				},
				fail,
			);
			req.once("response", (response) => {
				incoming = response;
				try {
					const status = response.statusCode ?? 0,
						raw = response.rawHeaders;
					if (
						settled ||
						!sent ||
						status < 200 ||
						status > 599 ||
						(status >= 300 && status < 400) ||
						(response.headers["content-encoding"] ?? "identity") !== "identity" ||
						raw.length > 128 ||
						Buffer.byteLength(raw.join("")) > HOST_MAX_HEADER_BYTES ||
						raw.some((part) => part.includes(key))
					)
						throw refused();
					const named = (name: string): string | undefined => {
						const values = raw.filter(
							(_part, index) => index % 2 === 1 && raw[index - 1]?.toLowerCase() === name,
						);
						if (values.length > 1) throw refused();
						return values[0];
					};
					const retryAfter = named("retry-after"),
						date = dateSample(named("date"), {
							readId,
							accountId,
							requestWall: sent.wall,
							requestMono: sent.mono,
							responseWall: clock.wallMs(),
							responseMono: clock.monotonicMs(),
						});
					response.once("aborted", fail);
					response.once("error", fail);
					response.on("data", (chunk: Buffer) => {
						if (settled) return;
						const joined = Buffer.concat([tail, chunk]);
						tail.fill(0);
						tail = Buffer.from(joined.subarray(Math.max(0, joined.length - keyBytes.length + 1)));
						const leaked = joined.includes(keyBytes);
						joined.fill(0);
						length += chunk.length;
						if (leaked || length > plan.maxBytes) return fail();
						chunks.push(Buffer.from(chunk));
					});
					response.once("end", () => {
						if (settled || !response.complete) return fail();
						finish({
							status,
							headers: retryAfter === undefined ? [] : [["retry-after", retryAfter]],
							date,
							body: Buffer.concat(chunks, length),
						});
					});
				} catch {
					fail();
				}
			});
		} catch {
			fail();
		}
	});
}

function dateSample(
	header: string | undefined,
	facts: Omit<BrokerDateSample, "header" | "dateMs">,
): BrokerDateSample | null {
	if (header === undefined) return null;
	try {
		return observeBrokerDate({ header, ...facts });
	} catch {
		return null;
	}
}
