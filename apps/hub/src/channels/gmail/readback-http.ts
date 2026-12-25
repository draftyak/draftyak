import { addAbortListener } from "node:events";
import { request as httpsRequest } from "node:https";
import type { HeaderList } from "@draftyak/protocol/hash";
import { HOST_MAX_ACTIVE_REQUESTS, HOST_MAX_HEADER_BYTES } from "@draftyak/protocol/host-channel";
import { parseStrict } from "@draftyak/protocol/jcs";
import type { CredentialRefresh, CredentialVault } from "../../credentials/vault.ts";
import { MAX_WAIT_MS, type TimerClock, withDeadline } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import { HUB_DRAIN_MS } from "../../lifecycle/state.ts";
import { MAX_GMAIL_RECEIPT_METADATA_BYTES } from "../../outbox/gmail-receipt.ts";
import { type BrokerDateSample, observeBrokerDate } from "../../outbox/scheduler-rules.ts";
import {
	createPinnedHttpsConnection,
	type EgressPolicy,
	resolveEgress,
} from "../../plugins/broker/network/index.ts";
import type { HubStore } from "../../store/store.ts";
import { GMAIL_UNITS, type GmailUnitLane, type GmailUnits } from "./quota.ts";
import { gmailErrorDetails, gmailRetryAt, isGmailRateLimit } from "./send-outcome.ts";

export const GMAIL_SEARCH_PAGE = 100;
const HOST = "gmail.googleapis.com";
const MAX_CONTENT_BYTES = 8 * 1_048_576;
const PART = "mimeType,filename,body(data,size)";
const HEADERS = "id,threadId,labelIds,internalDate,payload(headers(name,value)";
/** A conflict, a timeout and a cancelled request say nothing about what was asked. */
const NOT_ASKED: ReadonlySet<number> = new Set([408, 409, 499]);

/** The only requests the hub itself makes to Gmail besides an approved send. None changes anything. */
export type GmailReadRequest =
	| { readonly kind: "profile" }
	/** The same request as the read-back right after a send, so that both leave the same receipt. */
	| { readonly kind: "metadata"; readonly id: string }
	| { readonly kind: "content"; readonly id: string }
	| { readonly kind: "thread"; readonly id: string }
	| { readonly kind: "search"; readonly query: string; readonly pageToken?: string };
export interface GmailReadOptions {
	/** "claim" reads decide a waiting send and never wait. The others wait for their share. */
	readonly lane: GmailUnitLane;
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
	| {
			readonly ok: true;
			readonly json: unknown;
			readonly body: Uint8Array;
			readonly date: BrokerDateSample | null;
	  }
	| { readonly ok: false; readonly failure: GmailReadFailure; readonly retryAt?: number };
export interface GmailReader {
	read(
		accountId: string,
		read: GmailReadRequest,
		signal: AbortSignal,
		options: GmailReadOptions,
	): Promise<GmailReadResult>;
	/**
	 * Refuses new reads and ends the running ones. A renewal of the sign-in that has begun is waited
	 * for, at most HUB_DRAIN_MS, because one that is cut off costs the account its sign-in.
	 */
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
interface Source {
	readonly clock: TimerClock;
	readonly readId: string;
	readonly accountId: string;
}

const unavailable = (): Error => new Error("Gmail read unavailable");
const failure = (kind: GmailReadFailure, retryAt?: number): GmailReadResult =>
	Object.freeze({ ok: false, failure: kind, ...(retryAt === undefined ? {} : { retryAt }) });

export function planGmailRead(read: GmailReadRequest): Plan {
	const plan = (
		path: string,
		query: Readonly<Record<string, string>> | undefined,
		units: number,
		maxBytes: number = MAX_GMAIL_RECEIPT_METADATA_BYTES,
	): Plan =>
		Object.freeze({
			path: `/gmail/v1/users/me/${path}${query ? `?${new URLSearchParams(query)}` : ""}`,
			units,
			maxBytes,
		});
	switch (read.kind) {
		case "profile":
			// The broker's rules admit the profile only without a query.
			return plan("profile", undefined, GMAIL_UNITS.profile);
		case "metadata":
			return plan(
				`messages/${encodeURIComponent(read.id)}`,
				{ format: "metadata" },
				GMAIL_UNITS.message,
			);
		case "content":
			return plan(
				`messages/${encodeURIComponent(read.id)}`,
				{
					format: "full",
					fields: `${HEADERS},${PART},parts(${PART},parts(${PART},parts(${PART}))))`,
				},
				GMAIL_UNITS.message,
				MAX_CONTENT_BYTES,
			);
		case "thread":
			return plan(
				`threads/${encodeURIComponent(read.id)}`,
				{ format: "metadata", metadataHeaders: "From", fields: `id,messages(${HEADERS}))` },
				GMAIL_UNITS.thread,
			);
		case "search":
			return plan(
				"messages",
				{
					q: read.query,
					maxResults: String(GMAIL_SEARCH_PAGE),
					// The owner may have deleted a sent message already.
					includeSpamTrash: "true",
					fields: "messages(id,threadId),nextPageToken",
					...(read.pageToken === undefined ? {} : { pageToken: read.pageToken }),
				},
				GMAIL_UNITS.list,
			);
	}
}

/**
 * The hub's own bounded Gmail reads. They use the account's credential, the pinned network path
 * and the account's shared units, and they never retry by themselves.
 */
export function createGmailReader(options: {
	readonly store: HubStore;
	readonly vault: CredentialVault;
	readonly refresh: CredentialRefresh;
	readonly networkPolicy: EgressPolicy;
	readonly units: GmailUnits;
	readonly clock: TimerClock;
}): GmailReader {
	const { store, vault, refresh, networkPolicy, units, clock } = options,
		stop = new AbortController(),
		active = new Set<Promise<unknown>>();

	function referenceOf(accountId: string): string | undefined {
		try {
			return store.write(
				(tx) =>
					vault.describeBindingInTransaction(tx, {
						ownerKind: "account",
						ownerId: accountId,
						kind: "gmail-oauth",
					}).reference,
			);
		} catch {
			return undefined;
		}
	}
	async function ask(
		plan: Plan,
		source: Source,
		refreshAheadMs: number,
		signal: AbortSignal,
	): Promise<GmailReadResult> {
		const { accountId } = source,
			reference = referenceOf(accountId);
		if (reference === undefined) return failure("auth");
		const pin = await resolveEgress(HOST, 443, networkPolicy, signal),
			waiting = new AbortController(),
			link = addAbortListener(signal, () => waiting.abort());
		let answer: Answer;
		try {
			answer = await vault.withCredential(
				reference,
				{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
				{
					requestClass: "read",
					refreshAheadMs,
					signal: waiting.signal,
					refresh: (value, context) => {
						// From here on the vault's own time limit is the only one.
						link[Symbol.dispose]();
						return refresh(value, context);
					},
				},
				(value, use) => {
					// A read that has ended meanwhile starts no request with the new token.
					if (value.kind !== "gmail-oauth" || signal.aborted) throw unavailable();
					const either = AbortSignal.any([signal, use.signal]);
					return get(plan, pin, networkPolicy, value.accessToken, either, source);
				},
			);
		} catch {
			// A sign-in that Google has ended is gone here. Anything else may work again later.
			return failure(referenceOf(accountId) === reference ? "unavailable" : "auth");
		} finally {
			link[Symbol.dispose]();
		}
		const { status, headers, date, body } = answer;
		if (status < 300)
			try {
				return Object.freeze({ ok: true as const, json: parseStrict(body), body, date });
			} catch {
				return failure("malformed");
			}
		if (status >= 500 || NOT_ASKED.has(status)) return failure("unavailable");
		const { messages, reasons } = gmailErrorDetails(body);
		if (isGmailRateLimit(status, reasons))
			return failure("quota", gmailRetryAt(messages, headers, clock.wallMs()));
		if (status === 401 || status === 403) return failure("auth");
		return failure(status === 404 ? "not_found" : "rejected");
	}
	function track<T>(work: Promise<T>): Promise<T> {
		active.add(work);
		const ended = (): void => void active.delete(work);
		work.then(ended, ended);
		return work;
	}
	return Object.freeze({
		async read(
			accountId: string,
			read: GmailReadRequest,
			signal: AbortSignal,
			{ lane, readId, refreshAheadMs = 0, timeoutMs = MAX_WAIT_MS }: GmailReadOptions,
		): Promise<GmailReadResult> {
			const plan = planGmailRead(read),
				stopped = AbortSignal.any([signal, stop.signal]);
			try {
				while (units.reserve(accountId, lane, plan.units) === undefined) {
					const wait = Math.max(1, units.waitMs(accountId, lane, plan.units));
					if (lane === "claim") return failure("quota", clock.wallMs() + wait);
					await clock.after(Math.min(MAX_WAIT_MS, wait), stopped);
				}
			} catch {
				return failure("unavailable");
			}
			if (active.size >= HOST_MAX_ACTIVE_REQUESTS) return failure("unavailable");
			const source = { clock, accountId, readId: readId ?? newId(clock.wallMs()) },
				result = await withDeadline(
					clock,
					timeoutMs,
					(limit) => track(ask(plan, source, refreshAheadMs, limit)),
					stopped,
				);
			return result.ok ? result.value : failure("unavailable");
		},
		async drain(): Promise<void> {
			stop.abort();
			await withDeadline(clock, HUB_DRAIN_MS, () => Promise.allSettled([...active]));
		},
	});
}

function get(
	plan: Plan,
	pin: Awaited<ReturnType<typeof resolveEgress>>,
	policy: EgressPolicy,
	key: string,
	signal: AbortSignal,
	{ clock, readId, accountId }: Source,
): Promise<Answer> {
	const connection = createPinnedHttpsConnection(HOST, 443, pin, policy);
	return new Promise((resolve, reject) => {
		let settled = false,
			sent: { readonly requestWall: number; readonly requestMono: number } | undefined,
			length = 0;
		const chunks: Buffer[] = [];
		const finish = (answer?: Answer): void => {
			if (settled) return;
			settled = true;
			abort[Symbol.dispose]();
			request.destroy();
			connection.destroy();
			for (const chunk of chunks) chunk.fill(0);
			if (answer) resolve(answer);
			else reject(unavailable());
		};
		const fail = (): void => finish();
		const request = httpsRequest({
			...connection.options,
			method: "GET",
			path: plan.path,
			headers: {
				...connection.options.headers,
				accept: "application/json",
				"accept-encoding": "identity",
				authorization: `Bearer ${key}`,
			},
		});
		const abort = addAbortListener(signal, fail);
		request.on("error", fail);
		request.once("close", fail);
		request.once("response", (response) => {
			response.on("error", fail);
			const { statusCode: status = 0, headers, rawHeaders } = response;
			if (
				!sent ||
				status < 200 ||
				(status >= 300 && status < 400) ||
				status > 599 ||
				(headers["content-encoding"] ?? "identity") !== "identity" ||
				Buffer.byteLength(rawHeaders.join("")) > HOST_MAX_HEADER_BYTES
			)
				return fail();
			const timing = {
				...sent,
				responseWall: clock.wallMs(),
				responseMono: clock.monotonicMs(),
			};
			response.on("data", (chunk: Buffer) => {
				length += chunk.length;
				if (length > plan.maxBytes) return fail();
				chunks.push(chunk);
			});
			response.once("end", () => {
				if (settled) return;
				const body = Buffer.concat(chunks);
				// Neither a receipt nor anything else that is kept may ever hold the token.
				if (!response.complete || body.includes(key)) return fail();
				finish({
					status,
					headers: headers["retry-after"] ? [["retry-after", headers["retry-after"]]] : [],
					date: dateSample(headers.date, { readId, accountId, ...timing }),
					body,
				});
			});
		});
		connection.guard(
			request,
			() => settled || signal.aborted,
			() => {
				sent = { requestWall: clock.wallMs(), requestMono: clock.monotonicMs() };
				request.end();
			},
			fail,
		);
	});
}

function dateSample(
	header: string | undefined,
	facts: Omit<BrokerDateSample, "header" | "dateMs">,
): BrokerDateSample | null {
	try {
		return header === undefined ? null : observeBrokerDate({ header, ...facts });
	} catch {
		return null;
	}
}
