import { addAbortListener } from "node:events";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { HeaderList } from "@draftyak/protocol/hash";
import {
	HOST_JSON_MEMBER_MAX_DECODED_BYTES,
	HOST_MAX_STREAM_BYTES,
	HOST_REQUEST_TIMEOUT_MS,
	type HostErrorCode,
	type HostFetchParams,
	type HostFetchResult,
	HostHeaders,
} from "@draftyak/protocol/host-channel";
import { parseStrict } from "@draftyak/protocol/jcs";
import type { ChannelProfile } from "@draftyak/protocol/manifest";
import { type BlobRef, MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { fromBase64Url } from "@draftyak/protocol/scalars";
import type { AuditChain } from "../../audit/chain.ts";
import type {
	CredentialBinding,
	CredentialRefresh,
	CredentialUse,
	CredentialVault,
} from "../../credentials/vault.ts";
import type { TimerClock } from "../../kernel/clock.ts";
import {
	abandonNativeSendClassification,
	completeNativeGmailSendClassification,
	consumeNativeSendObservation,
	createNativeHttpSendTransport,
} from "../../outbox/http-send.ts";
import { MAX_SEND_BODY_BYTES } from "../../outbox/ticket-storage.ts";
import type { SendRedemption, SendTicketLedger } from "../../outbox/tickets.ts";
import type { HubStore } from "../../store/store.ts";
import type { PluginHostRequestContext } from "../supervisor/channel.ts";
import { PluginHostRefusal, refusalCode } from "../supervisor/errors.ts";
import {
	createJsonMemberDecoder,
	JsonMemberRefusal,
	type JsonMemberWriter,
	writeJsonMember,
} from "./blob/index.ts";
import {
	auditChannelDenial,
	type ChannelDecision,
	type ChannelDenialCode,
	type ChannelTicket,
	decideChannelRequest,
	isGmailLabelChange,
	refusedChannelTicket,
} from "./channel/index.ts";
import {
	createNativeMetadataConnection,
	type NativeMetadataConnection,
} from "./channel/native-connection.ts";
import { createNativeMetadataDelivery } from "./channel/native-metadata-delivery.ts";
import { DenialCounts } from "./denials.ts";
import {
	captureEgressPolicy,
	type EgressPolicy,
	type PinnedAddress,
	resolveEgress,
} from "./network/index.ts";

/** Hub facts about the calling instance's account; nothing in it comes from the plugin. */
export interface ChannelHostBinding {
	readonly accountId: string;
	readonly profile: ChannelProfile;
	readonly accountMode: AccountMode;
	/** Vault reference of the account's gmail-oauth or slack-token credential. */
	readonly credential: string;
	/** slack-v1 only: vault reference of the slack-app-token for apps.connections.open. */
	readonly appCredential?: string;
	/** The provider's refresh exchange. A read may start it; a send never does. */
	readonly refresh?: CredentialRefresh;
}

export type ChannelHostFetch = (
	params: HostFetchParams,
	context: PluginHostRequestContext,
) => Promise<HostFetchResult>;

export interface ChannelHostFetchOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly vault: CredentialVault;
	readonly clock: TimerClock;
	readonly networkPolicy: EgressPolicy;
	readonly tickets: SendTicketLedger;
	/** The binding of context.instanceId and context.generation, or undefined. */
	readonly bindingFor: (context: PluginHostRequestContext) => ChannelHostBinding | undefined;
	/**
	 * Asked about each allowed read before it goes out. A PluginHostRefusal is the plugin's answer, and
	 * DENIED counts and is recorded like a request that the rules refuse.
	 */
	readonly admitRead?: (params: HostFetchParams, context: PluginHostRequestContext) => void;
	/** False once nobody waits for the answer any more. That counts as no fault of the plugin. */
	readonly serves?: (context: PluginHostRequestContext) => boolean;
	/** The account's encrypted blob store. Without it every saveAs request is refused. */
	readonly blobWriter?: (
		binding: ChannelHostBinding,
		maxBytes: number,
		context: PluginHostRequestContext,
	) => JsonMemberWriter;
	/**
	 * Reads the body that channel_send names by reference and stops when the signal does. Without it
	 * such a send is refused.
	 */
	readonly readBlob?: (
		binding: ChannelHostBinding,
		body: BlobRef,
		maxBytes: number,
		signal: AbortSignal,
	) => Promise<Uint8Array>;
	/**
	 * The plugin itself broke the send rules or repeats refused requests: its instance is to be
	 * disabled, devices alerted.
	 */
	readonly onMisuse?: (context: PluginHostRequestContext) => void;
}

type AllowedRequest = Extract<ChannelDecision, { readonly allowed: true }>;
interface ProviderReply {
	readonly status: number;
	readonly headers: HeaderList;
	readonly body: Buffer | BlobRef;
}
type BufferedReply = ProviderReply & { readonly body: Buffer };
interface HeldReply {
	readonly instanceId: string;
	bytes: number;
}

/** The channel rules' ceiling for one provider reply. */
const MAX_ENTITY_BYTES = 35 * 1024 * 1024;
/** Only the mailbox's own address: the credential belongs to that one. */
const GMAIL_MESSAGE = /^\/gmail\/v1\/users\/me\/messages\/([\w-]{1,256})$/;
/** No longer than one request, as every refresh voids the ticket that waits for this credential. */
const REFRESH_AHEAD_MS = HOST_REQUEST_TIMEOUT_MS;
const REPLY_HEADERS = ["content-type", "etag", "last-modified", "content-length", "retry-after"];
const BOUND_FACTS = ["accountId", "profile", "accountMode", "credential", "appCredential"] as const;
const BODY_CREDENTIALS = ["access_token", "key", "oauth_token", "token"];
const JSON_TYPE = /^application\/json(?: ?; ?charset=utf-8)?$/i;
const FORM_TYPE = /^application\/x-www-form-urlencoded(?: ?; ?charset=utf-8)?$/i;

const refusal = (code: HostErrorCode): PluginHostRefusal => new PluginHostRefusal(code);
const replyLimit = (params: HostFetchParams): number =>
	params.stream === true ? HOST_MAX_STREAM_BYTES : MAX_INLINE_BYTES;

function contentType(headers: HeaderList): string {
	const types = headers.filter(([name]) => name.toLowerCase() === "content-type");
	return (types.length === 1 && types[0]?.[1]) || "";
}

function inlineBody({ body }: HostFetchParams): Uint8Array {
	if (body === undefined) return new Uint8Array();
	if (!("base64" in body)) throw refusal("UNSUPPORTED");
	const bytes = fromBase64Url(body.base64);
	if (bytes === undefined || bytes.length > MAX_INLINE_BYTES) throw refusal("BAD_REQUEST");
	return bytes;
}

/**
 * The provider also reads arguments and credentials from a body, so the query rule holds there. A
 * label change is held to its own rule too, and one that can't even be read is denied like the rest.
 */
function bodyDenial(
	profile: ChannelProfile,
	{ class: found, method, url, headers }: AllowedRequest,
	body: Uint8Array,
): ChannelDenialCode | undefined {
	const organizes = found === "organize";
	if (body.length === 0) return organizes ? "label_change" : undefined;
	const type = contentType(headers);
	let fields: unknown;
	let names: string[];
	try {
		if (method === "POST" && JSON_TYPE.test(type)) {
			fields = parseStrict(body);
			if (fields === null || typeof fields !== "object" || Array.isArray(fields))
				throw refusal("BAD_REQUEST");
			names = Object.keys(fields);
		} else if (method === "POST" && profile === "slack-v1" && FORM_TYPE.test(type)) {
			const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
			names = [...new URLSearchParams(text).keys()];
		} else throw refusal("BAD_REQUEST");
	} catch {
		if (organizes) return "label_change";
		throw refusal("BAD_REQUEST");
	}
	if (names.some((name) => name.startsWith("$"))) return "system_parameter";
	if (names.some((name) => BODY_CREDENTIALS.includes(name.toLowerCase())))
		return "query_credential";
	return organizes && !isGmailLabelChange(url, fields) ? "label_change" : undefined;
}

function credentialFor(
	binding: ChannelHostBinding,
	url: URL,
): { readonly reference: string; readonly owner: CredentialBinding } {
	const account = { ownerKind: "account", ownerId: binding.accountId } as const;
	if (binding.profile !== "slack-v1")
		return { reference: binding.credential, owner: { ...account, kind: "gmail-oauth" } };
	if (url.pathname !== "/api/apps.connections.open")
		return { reference: binding.credential, owner: { ...account, kind: "slack-token" } };
	if (binding.appCredential === undefined) throw refusal("DENIED");
	return { reference: binding.appCredential, owner: { ...account, kind: "slack-app-token" } };
}

/** The mail that a read asks Gmail for, so that only the answer to it says how Gmail files it. */
const askedMail = (method: string, { pathname }: URL): string | undefined =>
	method === "GET" ? GMAIL_MESSAGE.exec(pathname)?.[1] : undefined;

/** The provider's reply once it begins; `ready` runs on the verified connection, before any byte. */
function begin(
	request: ClientRequest,
	connection: NativeMetadataConnection,
	signal: AbortSignal,
	ready: () => void,
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const lost = (): void => reject(refusal("TIMEOUT"));
		request.on("error", lost);
		request.once("close", lost);
		request.once("response", (response) => {
			const status = response.statusCode ?? 0;
			if (status < 200 || (status >= 300 && status < 400) || status > 599)
				reject(refusal("DENIED"));
			else resolve(response);
		});
		connection.guard(request, () => signal.aborted, ready, lost);
	});
}

function replyHeaders(headers: IncomingHttpHeaders): HeaderList {
	return REPLY_HEADERS.flatMap((name) => {
		const value = headers[name];
		const row = typeof value === "string" ? HostHeaders.safeParse([[name, value]]) : undefined;
		return row?.success ? row.data : [];
	});
}

/** Stores the whole reply unchanged; nothing of it is visible before the commit. */
async function saveBlob(
	entity: AsyncIterable<Uint8Array>,
	writer: JsonMemberWriter,
	signal: AbortSignal,
): Promise<BlobRef> {
	try {
		for await (const chunk of entity) await writer.write(chunk, signal);
		const saved = await writer.commit(signal);
		signal.throwIfAborted();
		return saved;
	} catch (error) {
		await writer.abort();
		throw error;
	}
}

function deliver(
	reply: BufferedReply,
	params: HostFetchParams,
	context: PluginHostRequestContext,
	ended = (): void => undefined,
): HostFetchResult {
	if (reply.body.length > replyLimit(params)) throw refusal("TOO_LARGE");
	const delivery = createNativeMetadataDelivery(
		reply,
		{
			replyWritten: context.replyWritten,
			writeChunk: (chunk) =>
				context.notify({ jsonrpc: "2.0", method: "host/stream.chunk", params: chunk }),
		},
		params.stream === true,
		context.signal,
	);
	// A reply or chunk that can't be written ends the stream; no one is left to tell.
	void delivery.complete().then(ended, ended);
	return delivery.result;
}

/** Answers host/fetch for channel plugins. TIMEOUT means the provider gave no usable answer. */
export function createChannelHostFetch(options: ChannelHostFetchOptions): ChannelHostFetch {
	const { store, audit, vault, clock, tickets, blobWriter, readBlob, onMisuse } = options;
	const { bindingFor, admitRead, serves } = options;
	// Both providers are public, so a local address is never an answer for them.
	const policy = captureEgressPolicy({
		...captureEgressPolicy(options.networkPolicy),
		allowLocal: false,
	});
	const sends = createNativeHttpSendTransport({
		ledger: tickets,
		vault,
		networkPolicy: policy,
		clock,
	});
	/** Instances whose send body is being read. */
	const reading = new Set<string>();
	/** Replies in memory until the plugin has them. */
	const held = new Set<HeldReply>();
	const denials = new DenialCounts(clock.monotonicMs());

	/** Counts one more chunk; false once the instance's open replies are over one stream's limit. */
	function hold(reply: HeldReply, bytes: number): boolean {
		reply.bytes += bytes;
		let all = 0;
		for (const other of held) if (other.instanceId === reply.instanceId) all += other.bytes;
		return all <= HOST_MAX_STREAM_BYTES;
	}

	function deny(
		context: PluginHostRequestContext,
		code: ChannelDenialCode,
		accountId?: string,
		misuse = false,
	): never {
		const { instanceId, generation } = context;
		const count = denials.add(`${instanceId} ${generation}`, code, clock.monotonicMs());
		const caller = { instanceId, ...(accountId ? { accountId } : {}) };
		try {
			if (count.records.length > 0)
				store.write((tx) => {
					for (const recorded of count.records)
						auditChannelDenial(audit, tx, caller, recorded, clock.wallMs());
				});
		} finally {
			if (misuse || count.misuse) onMisuse?.(context);
		}
		throw refusal("DENIED");
	}

	/** Whether the instance still has the account that the request was admitted with. */
	function isCurrent(context: PluginHostRequestContext, binding: ChannelHostBinding): boolean {
		if (serves?.(context) === false) return false;
		const now = bindingFor(context);
		return now !== undefined && BOUND_FACTS.every((fact) => now[fact] === binding[fact]);
	}

	/** The ledger's durable record is the outcome; the plugin only gets the provider's reply. */
	async function send(
		redemption: SendRedemption,
		params: HostFetchParams,
		context: PluginHostRequestContext,
		binding: ChannelHostBinding,
	): Promise<HostFetchResult> {
		let reply: BufferedReply;
		try {
			const seen = consumeNativeSendObservation(
				await sends.send(redemption, context.signal, () => isCurrent(context, binding)),
			);
			if (seen.kind === "transport") throw refusal(seen.written === "none" ? "DENIED" : "TIMEOUT");
			if (binding.profile === "slack-v1") abandonNativeSendClassification(seen.pending);
			else await completeNativeGmailSendClassification(seen.pending).catch(() => undefined);
			reply = { status: seen.status, headers: seen.headers, body: Buffer.from(seen.body) };
		} catch (error) {
			// Anything else may have happened after the message left.
			throw error instanceof PluginHostRefusal ? error : refusal("TIMEOUT");
		}
		return deliver(reply, params, context);
	}

	async function ask(
		params: HostFetchParams,
		context: PluginHostRequestContext,
		binding: ChannelHostBinding,
		{ method, url: href, headers }: AllowedRequest,
		body: Uint8Array,
		own: HeldReply,
		leaves: () => void,
	): Promise<HostFetchResult> {
		const url = new URL(href);
		const { reference, owner } = credentialFor(binding, url);
		// The vault and the blob writer replace what is thrown through them, so the first cause is kept.
		let failure: PluginHostRefusal | undefined;
		const fail = (code: HostErrorCode): PluginHostRefusal => {
			failure ??= refusal(code);
			return failure;
		};

		async function* entity(
			response: IncomingMessage,
			token: string,
			limit: number,
		): AsyncGenerator<Buffer, void> {
			let size = 0;
			let tail: Buffer = Buffer.alloc(0);
			try {
				for await (const chunk of response as AsyncIterable<Buffer>) {
					size += chunk.length;
					if (size > limit) throw fail("TOO_LARGE");
					const joined = Buffer.concat([tail, chunk]);
					if (joined.includes(token)) throw fail("DENIED");
					tail = joined.subarray(Math.max(0, joined.length - token.length + 1));
					yield chunk;
				}
			} catch {
				throw fail("TIMEOUT");
			}
			if (!response.complete) throw fail("TIMEOUT");
			if (!isCurrent(context, binding)) throw fail("DENIED");
		}

		async function receive(
			response: IncomingMessage,
			token: string,
			signal: AbortSignal,
		): Promise<ProviderReply> {
			const status = response.statusCode ?? 0;
			const encoding = response.headers["content-encoding"];
			if (encoding !== undefined && encoding !== "identity") throw fail("UNSUPPORTED");
			const kept = replyHeaders(response.headers);
			if (kept.some(([, value]) => value.includes(token))) throw fail("DENIED");
			const { saveAs } = params;
			// A member is only taken from a 2xx reply; any other keeps its ordinary inline error body.
			if (blobWriter !== undefined && saveAs !== undefined && (saveAs === "blob" || status < 300)) {
				const writer = blobWriter(binding, HOST_JSON_MEMBER_MAX_DECODED_BYTES, context);
				const saved =
					saveAs === "blob"
						? await saveBlob(
								entity(response, token, HOST_JSON_MEMBER_MAX_DECODED_BYTES),
								writer,
								signal,
							)
						: await writeJsonMember(
								createJsonMemberDecoder(saveAs.member),
								entity(response, token, MAX_ENTITY_BYTES),
								writer,
								signal,
								askedMail(method, url),
							);
				return { status, headers: kept, body: saved };
			}
			const chunks: Buffer[] = [];
			for await (const chunk of entity(response, token, replyLimit(params))) {
				if (!hold(own, chunk.length)) throw fail("TOO_LARGE");
				chunks.push(chunk);
			}
			return { status, headers: kept, body: Buffer.concat(chunks) };
		}

		async function exchange(
			pin: PinnedAddress,
			token: string,
			signal: AbortSignal,
		): Promise<ProviderReply> {
			const connection = createNativeMetadataConnection(url.hostname, 443, pin, policy);
			let request: ClientRequest | undefined;
			const stop = addAbortListener(signal, () => request?.destroy());
			try {
				const opened = httpsRequest({
					...connection.options,
					method,
					path: url.pathname + url.search,
					headers: {
						// The pinned path refuses every 3xx, a 304 too, so no read is sent as conditional.
						...Object.fromEntries(headers.filter(([name]) => !name.startsWith("if-"))),
						"accept-encoding": "identity",
						...connection.options.headers,
					},
				});
				request = opened;
				const response = await begin(opened, connection, signal, () => {
					if (!isCurrent(context, binding)) throw fail("DENIED");
					opened.setHeader("authorization", `Bearer ${token}`);
					leaves();
					opened.end(body);
				});
				return await receive(response, token, signal);
			} finally {
				stop[Symbol.dispose]();
				request?.destroy();
				await connection.destroyAndDrain().catch(() => undefined);
			}
		}

		let pin: PinnedAddress;
		try {
			pin = await resolveEgress(url.hostname, 443, policy, context.signal);
		} catch {
			throw refusal("TIMEOUT");
		}
		let lease: CredentialUse | undefined;
		let reply: ProviderReply | undefined;
		try {
			await vault.withCredential(
				reference,
				owner,
				{
					requestClass: "read",
					signal: context.signal,
					...(binding.refresh
						? { refresh: binding.refresh, refreshAheadMs: REFRESH_AHEAD_MS }
						: {}),
				},
				async (value, use) => {
					lease = use;
					try {
						if (!("accessToken" in value)) throw refusal("DENIED");
						reply = await exchange(pin, value.accessToken, use.signal);
					} catch (error) {
						throw fail(error instanceof JsonMemberRefusal ? error.hostError : refusalCode(error));
					}
				},
			);
		} catch {
			if (lease === undefined) {
				if (binding.refresh === undefined) throw refusal("DENIED");
				// Throws for a revoked credential; one that is still active only failed to refresh for now.
				vault.describe(reference, owner);
				throw refusal("TIMEOUT");
			}
			if (lease.signal.aborted) {
				// Revoked, replaced or disconnected during the call. If only its time ran out, another request
				// is renewing it, and that is no refusal.
				const { generation } = vault.describe(reference, owner);
				const outlived = generation === lease.generation && !context.signal.aborted;
				throw refusal(outlived ? "TIMEOUT" : "DENIED");
			}
			if (reply === undefined) throw failure ?? refusal("DENIED");
			// Another request's refresh moved the credential on; this complete reply stays valid.
		}
		if (reply === undefined) throw refusal("DENIED");
		const { body: received } = reply;
		if (Buffer.isBuffer(received))
			return deliver({ ...reply, body: received }, params, context, () => void held.delete(own));
		held.delete(own);
		return { ...reply, body: received };
	}

	/** The exact bytes of a ticketed request, or undefined when it can't be the approved send. */
	async function sendBody(
		params: HostFetchParams,
		context: PluginHostRequestContext,
	): Promise<Uint8Array | undefined> {
		const { body, saveAs } = params;
		const binding = bindingFor(context);
		if (binding === undefined || saveAs !== undefined) return undefined;
		if (body === undefined || "base64" in body) return inlineBody(params);
		const { instanceId, signal } = context;
		// An instance has one send at a time, and a cancelled one counts until its read has ended.
		if (reading.has(instanceId)) throw refusal("TOO_LARGE");
		reading.add(instanceId);
		try {
			return await readBlob?.(binding, body, MAX_SEND_BODY_BYTES, signal);
		} catch {
			return undefined;
		} finally {
			reading.delete(instanceId);
		}
	}

	/** The account as it is now, with the decision for the request; a denial is audited and thrown. */
	function admit(
		params: HostFetchParams,
		context: PluginHostRequestContext,
		ticket: ChannelTicket,
	): { readonly binding: ChannelHostBinding; readonly decision: AllowedRequest } {
		const found = context.kind === "channel" ? bindingFor(context) : undefined;
		if (found === undefined) return deny(context, "off_profile");
		const binding = { ...found };
		const decision = decideChannelRequest(binding, params, ticket);
		if (!decision.allowed)
			return deny(context, decision.code, binding.accountId, decision.disablePlugin);
		return { binding, decision };
	}

	async function answer(
		params: HostFetchParams,
		context: PluginHostRequestContext,
	): Promise<HostFetchResult> {
		const { instanceId } = context;
		const ticketed = params.sendTicket !== undefined;
		const sent = ticketed ? await sendBody(params, context) : undefined;
		if (context.signal.aborted) throw refusal("TIMEOUT");
		let redemption: SendRedemption | undefined;
		let ticket: ChannelTicket = { state: "absent" };
		if (ticketed) {
			// Without a place no attempt begins, so a ticket used up here would never end.
			if (!sends.hasRoom()) throw refusal("TOO_LARGE");
			const type = contentType(params.headers);
			try {
				redemption = tickets.redeem({
					ticket: params.sendTicket,
					instanceId,
					method: params.method,
					url: params.url,
					contentType: type,
					// The one header the hub renders; anything else the plugin set is dropped.
					headers: [["content-type", type]],
					// Without a body the ledger refuses the ticket as invalid, which uses it up too.
					body: sent as Uint8Array,
				});
				ticket = { state: "redeemed" };
			} catch (error) {
				ticket = refusedChannelTicket(error);
			}
		}
		let admitted: ReturnType<typeof admit>;
		try {
			admitted = admit(params, context, ticket);
		} catch (error) {
			// The ticket is used up, so its attempt ends here: an aborted send stores that nothing left.
			if (redemption !== undefined)
				await sends.send(redemption, AbortSignal.abort()).catch(() => undefined);
			throw error;
		}
		const { binding, decision } = admitted;
		if (redemption !== undefined) return send(redemption, params, context, binding);
		if (params.saveAs !== undefined && blobWriter === undefined) throw refusal("UNSUPPORTED");
		const body = inlineBody(params);
		const denial = bodyDenial(binding.profile, decision, body);
		if (denial !== undefined) return deny(context, denial, binding.accountId);
		try {
			admitRead?.(params, context);
		} catch (error) {
			if (refusalCode(error) !== "DENIED") throw error;
			return deny(context, "channel_refused", binding.accountId);
		}
		const own = { instanceId, bytes: 0 };
		held.add(own);
		let left = false;
		try {
			return await ask(params, context, binding, decision, body, own, () => {
				left = true;
			});
		} catch (error) {
			held.delete(own);
			// Once it has left, a label change may have been made, so no failure calls it refused.
			throw left && decision.class === "organize" ? refusal("TIMEOUT") : error;
		}
	}

	return async (params, context) => {
		try {
			return await answer(params, context);
		} catch (error) {
			throw refusal(refusalCode(error));
		}
	};
}
