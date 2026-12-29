import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { GmailFake, GmailMessage } from "@draftyak/fakes";
import type { GmailCredentialDeadline } from "../../src/channels/gmail/connection/google-credentials.ts";
import type { GmailGrantFacts } from "../../src/channels/gmail/horizon.ts";
import type { GmailUnits } from "../../src/channels/gmail/quota.ts";
import type { GmailSyncedMail } from "../../src/channels/gmail/quota-daily.ts";
import type { GmailReader } from "../../src/channels/gmail/readback-http.ts";
import type { GmailSendChannel } from "../../src/channels/gmail/send-services.ts";
import type { CredentialRefresh } from "../../src/credentials/vault.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import type { NetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { SendHub as Hub, Run, StartOptions } from "../lifecycle/send-path-fixture.ts";
import type { ApprovedItem, Kind } from "../outbox/claim-fixture.ts";
import type { ApprovalOptions } from "../outbox/claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { createGmailFake, GMAIL_MODIFY_SCOPE } = await import("@draftyak/fakes");
const { SECOND, SendHub } = await import("../lifecycle/send-path-fixture.ts");
const { attemptOf, claimItem } = await import("../outbox/claim-port-fixture.ts");
const { createTlsFixture } = await import("../plugins/broker/tls-fixture.ts");
const { GmailUnitBudget } = await import("../../src/channels/gmail/quota.ts");
const { createGmailReader } = await import("../../src/channels/gmail/readback-http.ts");
const { createGmailSendChannel } = await import("../../src/channels/gmail/send-services.ts");
const { GmailSends } = await import("../../src/channels/gmail/sent-evidence.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const { readIssuedRequest } = await import("../../src/outbox/executor.ts");
const { SendTicketLedger } = await import("../../src/outbox/tickets.ts");
const { withNetworkTestHooks } = await import("../../src/plugins/broker/network/test-context.ts");

export const OWNER = "dytest-owner@example.invalid";
export const FRIEND = "dytest-recipient@example.invalid";
const TOKEN = "DYTEST-token";
const BASE = "/gmail/v1/users/me";
/** One TLS identity for the whole file; its key never leaves the memory. */
const tls = await createTlsFixture(["gmail.googleapis.com"]);

export interface WireRequest {
	readonly method: string;
	readonly url: string;
	/** The same without the common start of all Gmail paths. */
	readonly path: string;
	readonly contentType: string | undefined;
	readonly body: Buffer;
}
/** Answers a request itself, or lets the Gmail fake answer when it returns false. */
export type Intercept = (
	request: WireRequest,
	response: ServerResponse,
	socket: IncomingMessage["socket"],
) => boolean | Promise<boolean>;
export const isSend = ({ path }: WireRequest): boolean => path.startsWith("/messages/send?");
export const isReadBack = ({ path }: WireRequest): boolean => path.endsWith("?format=metadata");
export const isSearch = ({ path }: WireRequest): boolean => path.startsWith("/messages?");
export const isContent = ({ path }: WireRequest): boolean => path.includes("?format=full");
export function answer(response: ServerResponse, status: number, body: unknown = {}): true {
	response.statusCode = status;
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify(body));
	return true;
}
/** Google's usual error answer. */
export const refuse = (response: ServerResponse, status: number, reason: string): true =>
	answer(response, status, {
		error: { code: status, message: "DYTEST refused", errors: [{ reason, message: "DYTEST" }] },
	});

/** What the hub's other parts tell the Gmail channel. The tests change it. */
export interface Google {
	/** Accounts whose sign-in Google has ended. */
	readonly signedOut: Map<string, GmailCredentialDeadline>;
	limit: number;
	synced: readonly GmailSyncedMail[] | undefined;
	grant: GmailGrantFacts | undefined;
	refresh: CredentialRefresh;
}
/**
 * The hub's send path over a real encrypted store, with real approvals, tickets, TLS and network
 * rules. Only Gmail itself is the synthetic one.
 */
export class GmailHub {
	readonly hub: Hub;
	readonly fake: GmailFake;
	readonly wire: WireRequest[] = [];
	readonly google: Google = {
		signedOut: new Map(),
		limit: 500,
		synced: [],
		grant: undefined,
		refresh: async () => {
			throw new Error("DYTEST no refresh");
		},
	};
	intercept: Intercept | undefined;
	/** How far Gmail's clock is ahead of the hub's. */
	aheadMs = 0;
	/** Runs when a connection to Gmail is about to be opened. */
	beforeDial: (() => void) | undefined;
	channel: GmailSendChannel | undefined;
	readonly #server = createServer({ key: tls.key, cert: tls.cert });
	readonly #sockets = new Set<IncomingMessage["socket"]>();
	readonly #held = new Set<IncomingMessage["socket"]>();
	#dialled = 0;
	#accepted = 0;
	#hooks: NetworkTestHooks = {};

	private constructor(hub: Hub) {
		this.hub = hub;
		this.fake = createGmailFake({
			accessGrant: (token) =>
				token === TOKEN
					? { scopes: [GMAIL_MODIFY_SCOPE], expiresAt: this.now() + 3_600_000 }
					: undefined,
			clock: { now: () => this.now() },
		});
	}
	/** The time by Gmail's clock. */
	now(): number {
		return this.hub.clock.wall + this.aheadMs;
	}
	/** Sets the computer's clock. Gmail's stays as it is. */
	setClock(byMs: number): void {
		this.hub.clock.wall += byMs;
		this.aheadMs -= byMs;
	}
	static async open(): Promise<GmailHub> {
		const gmail = new GmailHub(await SendHub.open());
		await gmail.#listen();
		return gmail;
	}
	async #listen(): Promise<void> {
		const server = this.#server;
		server.on("tlsClientError", () => undefined);
		server.on("connection", (socket) => {
			this.#accepted++;
			this.#sockets.add(socket);
			socket.once("close", () => {
				this.#sockets.delete(socket);
				this.#held.delete(socket);
			});
		});
		server.on("request", (request, response) => {
			void this.#answer(request, response).catch(() => request.socket.destroy());
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("DYTEST bind failed");
		this.#hooks = {
			ca: tls.ca,
			resolve: async () => [{ address: "8.8.8.8", family: 4 }],
			dial: () => {
				this.beforeDial?.();
				this.#dialled++;
				return { address: "127.0.0.1", family: 4, port: address.port };
			},
		};
	}
	async #answer(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of incoming) chunks.push(chunk as Buffer);
		const url = incoming.url ?? "",
			request: WireRequest = {
				method: incoming.method ?? "",
				url,
				path: url.slice(url.indexOf(BASE) + BASE.length),
				contentType: incoming.headers["content-type"],
				body: Buffer.concat(chunks),
			};
		if (incoming.headers.authorization !== `Bearer ${TOKEN}`) throw new Error("DYTEST token");
		this.wire.push(request);
		response.setHeader("date", new Date(this.now()).toUTCString());
		if (await this.intercept?.(request, response, incoming.socket)) return;
		if (request.path.startsWith("/profile")) {
			answer(response, 200, { emailAddress: OWNER });
			return;
		}
		const given = await this.deliver(request);
		response.statusCode = given.status;
		for (const [name, value] of given.headers)
			if (name === "content-type" || name === "retry-after") response.setHeader(name, value);
		response.end(Buffer.from(await given.arrayBuffer()));
	}
	/** Lets the fake do what the request says, whatever the hub gets to hear about it. */
	deliver({ method, url, contentType, body }: WireRequest): Promise<Response> {
		return this.fake.fetch(
			new Request(`https://gmail.googleapis.com${url}`, {
				method,
				headers: {
					authorization: `Bearer ${TOKEN}`,
					...(contentType && { "content-type": contentType }),
				},
				...(body.length > 0 && { body: new Uint8Array(body) }),
			}),
		);
	}
	/** Leaves a request without an answer, so that time can pass meanwhile. */
	hold(socket: IncomingMessage["socket"]): true {
		// The connection event brings the plain socket below the encrypted one.
		for (const open of this.#sockets)
			if (open.remotePort === socket.remotePort) this.#held.add(open);
		return true;
	}

	approve(
		kind: Kind = "now",
		options: ApprovalOptions & { readonly laterMs?: number } = {},
	): Promise<ApprovedItem> {
		return this.hub.approve(kind, { ...options, channel: "email" });
	}
	/** Runs work that asks Gmail outside of a started send path. */
	online<T>(work: () => T): T {
		return withNetworkTestHooks(this.#hooks, work);
	}
	/** The hub's reader over the same store and sign-ins, without a send path. */
	reader(units: GmailUnits = new GmailUnitBudget(this.hub.clock)): GmailReader {
		const { store, vault } = this.hub.port.options;
		return createGmailReader({
			store,
			vault,
			refresh: (value, context) => this.google.refresh(value, context),
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			units,
			clock: this.hub.clock,
		});
	}
	async start(options: StartOptions = {}): Promise<Run> {
		const { google, hub } = this,
			run = await this.online(() =>
				hub.start({
					email: (parts) => {
						this.channel = createGmailSendChannel({
							credentials: {
								refresh: (value, context) => google.refresh(value, context),
								deadline: (id) => google.signedOut.get(id) ?? null,
							},
							dailyLimit: () => google.limit,
							synced: (_id, since) =>
								google.synced?.filter(({ internalDate }) => internalDate > since),
							grant: () => google.grant,
							readUnits: new GmailUnitBudget(parts.clock),
						})(parts);
						return this.channel;
					},
					...options,
				}),
			);
		await this.quiet();
		return run;
	}
	async stop(run: Run): Promise<void> {
		const stopped = run.lifecycle.stop("shutdown");
		void run.path.drain();
		let ended = false;
		void stopped.then(() => {
			ended = true;
		});
		for (let turn = 0; turn < 60 && !ended; turn++) await this.pass(SECOND);
		await stopped;
	}
	/** Waits until no request is under way, for real: the network doesn't follow the test's clock. */
	async quiet(): Promise<void> {
		const start = performance.now();
		for (let idle = 0; idle < 6; ) {
			if (performance.now() - start > 20_000) throw new Error("DYTEST network never quiet");
			await new Promise((resolve) => setImmediate(resolve));
			const isBusy =
				this.#dialled > this.#accepted ||
				[...this.#sockets].some((socket) => !this.#held.has(socket));
			idle = isBusy ? 0 : idle + 1;
		}
	}
	/** Lets time pass in steps, and every request on the way get its answer. */
	async pass(ms: number, stepMs: number = SECOND): Promise<void> {
		for (let left = ms; left > 0; left -= stepMs) {
			this.hub.clock.advance(Math.min(left, stepMs));
			await this.quiet();
		}
	}
	/** Until the item is due, and a few seconds for its claim and its request. */
	async passDue({ notBefore }: ApprovedItem): Promise<void> {
		await this.pass(notBefore - this.hub.clock.wall + 5 * SECOND);
	}

	/** Google has ended the account's sign-in. */
	signOut({ binding }: ApprovedItem): void {
		const { wall } = this.hub.clock;
		this.google.signedOut.set(binding.accountId, { invalidAt: wall, deleteAt: wall + 86_400_000 });
	}
	/** Every request to send that has reached Gmail. */
	sends(): readonly WireRequest[] {
		return this.wire.filter(isSend);
	}
	/** Gmail's own copy of what it sent, by the order of arrival. */
	sent(order = 1): GmailMessage {
		return this.fake.message(`sent_${order}`);
	}
	/** The item's stored attempt: its state, the bytes it was issued for and its receipt. */
	attempt({ id }: Pick<ApprovedItem, "id">):
		| {
				readonly id: string;
				readonly state: string;
				readonly contentType: string;
				readonly body: Uint8Array;
				readonly receipt: NativeGmailSendReceiptData | undefined;
		  }
		| undefined {
		const { port } = this.hub,
			{ attempts } = port.options,
			found = attemptOf(port, id);
		return (
			found && {
				id: found.id,
				state: found.state,
				contentType: found.ticket.contentType,
				body: found.body,
				receipt: attempts.read((tx) => {
					const row = attempts.find(tx, "outbox_id", id);
					return row && attempts.gmailReceipt(tx, row);
				}),
			}
		);
	}
	/** What the hub keeps of the send beside its ticket and receipt. */
	kept({
		id,
	}: Pick<ApprovedItem, "id">):
		| { readonly namedId: string | null; readonly ended: string | null; readonly evidence: string }
		| undefined {
		return this.hub.f.native.store.read((db) =>
			db.get(
				"SELECT named_id AS namedId,ended,evidence FROM main.native_gmail_sends WHERE outbox_id=?",
				[id],
			),
		);
	}
	/** The account's stored sign-in. Its number goes up with every new token that is saved. */
	signIn({ binding }: ApprovedItem): { readonly status: string; readonly saves: number } {
		const row = this.hub.f.native.store.read((db) =>
			db.get<{ status: string; saves: number }>(
				"SELECT status,generation AS saves FROM main.credentials WHERE owner_id=? ORDER BY id DESC LIMIT 1",
				[binding.accountId],
			),
		);
		if (!row) throw new Error("DYTEST no sign-in");
		return row;
	}
	draft({ binding }: ApprovedItem): { readonly state: string; readonly locked: boolean } {
		const { draft, lockId } = this.hub.f.revisions.current(binding);
		return { state: draft.state, locked: lockId !== null };
	}
	/** Claims the item when it is due and leaves its attempt at this step, as a crash would. */
	async leave(item: ApprovedItem, step: "ISSUED" | "REDEEMED" | "SENDING"): Promise<void> {
		const { port, f, clock } = this.hub,
			{ native, target } = f,
			{ vault, attempts } = port.options,
			ledger = new SendTicketLedger(native.store, native.audit, vault, native.key, clock),
			sends = new GmailSends({
				store: native.store,
				attempts,
				outbox: target,
				ownSends: { record: () => {} },
				masterKey: native.key,
			}),
			claims = createSendClaims({
				...port.options,
				issuers: { email: (tx, issue) => sends.issue(tx, issue) },
			});
		clock.advance(item.notBefore - clock.wall);
		const claimed = await claimItem(port, item, {}, claims);
		if (claimed.kind !== "claimed") throw new Error("DYTEST claim refused");
		if (step !== "ISSUED") {
			const redeemed = ledger.redeem(
				readIssuedRequest(attempts, String(this.attempt(item)?.id)).request,
			);
			if (step === "SENDING") ledger.beginDispatch(redeemed);
		}
		sends.destroy();
		ledger.destroy();
	}
	async close(): Promise<void> {
		this.#server.closeAllConnections();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
		await this.hub.close();
		requireLoopbackNetworkGuard().assertActive();
	}
}
