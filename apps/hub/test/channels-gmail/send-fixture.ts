import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import os from "node:os";
import path from "node:path";
import {
	createGmailFake,
	GMAIL_MODIFY_SCOPE,
	type GmailFake,
	type GmailOptions,
} from "@draftyak/fakes";
import type { CurrentSendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { contentHash } from "@draftyak/protocol/snapshot";
import { AuditChain } from "../../src/audit/chain.ts";
import { GmailPacing, GmailUnitBudget } from "../../src/channels/gmail/quota.ts";
import { createGmailReader, type GmailReader } from "../../src/channels/gmail/readback-http.ts";
import { createGmailSender, type GmailSender } from "../../src/channels/gmail/send.ts";
import { prepareGmailSend } from "../../src/channels/gmail/send-evidence.ts";
import {
	GMAIL_SEND_MIGRATIONS,
	type GmailSendClaim,
	GmailSends,
} from "../../src/channels/gmail/sent-evidence.ts";
import { type CredentialRefresh, CredentialVault } from "../../src/credentials/vault.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import {
	createNativeHttpSendTransport,
	type NativeHttpSendTransport,
} from "../../src/outbox/http-send.ts";
import { SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
import {
	type NetworkTestHooks,
	withNetworkTestHooks,
} from "../../src/plugins/broker/network/test-context.ts";
import { HubStore } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import { createTlsFixture } from "../plugins/broker/tls-fixture.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";

export const OWNER = "owner@draftyak.example";
export interface WireRequest {
	readonly method: string;
	readonly path: string;
	readonly authorization: string | undefined;
	readonly contentType: string | undefined;
	readonly body: Buffer;
}
/** Answers the request itself when it returns true; the Gmail fake answers otherwise. */
export type Intercept = (
	request: WireRequest,
	response: ServerResponse,
	socket: IncomingMessage["socket"],
) => boolean | Promise<boolean>;

/** A clock the test moves by hand; every wait it owes ends when its time has come. */
export class ManualTime implements TimerClock {
	wall = 1_800_000_000_000;
	mono = 10_000;
	readonly waits: number[] = [];
	readonly #timers = new Set<{ at: number; done: () => void }>();
	wallMs = (): number => this.wall;
	monotonicMs = (): number => this.mono;
	after = (ms: number, signal?: AbortSignal): Promise<void> =>
		new Promise((resolve, reject) => {
			const abort = () => {
				this.#timers.delete(timer);
				reject(signal?.reason ?? new Error("DYTEST aborted"));
			};
			const timer = {
				at: this.mono + ms,
				done: () => {
					signal?.removeEventListener("abort", abort);
					resolve();
				},
			};
			if (signal?.aborted) return abort();
			signal?.addEventListener("abort", abort, { once: true });
			this.waits.push(ms);
			this.#timers.add(timer);
		});
	advance(ms: number): void {
		this.wall += ms;
		this.mono += ms;
		for (const timer of [...this.#timers])
			if (timer.at <= this.mono) {
				this.#timers.delete(timer);
				timer.done();
			}
	}
}

interface GmailServices {
	store: HubStore;
	vault: CredentialVault;
	ledger: SendTicketLedger;
	storage: SendTicketStorage;
	sends: GmailSends;
	reader: GmailReader;
	transport: NativeHttpSendTransport;
	pacing: GmailPacing;
	sender: GmailSender;
}
export interface GmailFixture extends GmailServices {
	readonly audit: AuditChain;
	readonly key: MasterKey;
	readonly time: ManualTime;
	readonly fake: GmailFake;
	readonly wire: WireRequest[];
	readonly accountId: string;
	readonly reference: string;
	readonly token: string;
	readonly modes: Map<string, "full" | "read_only">;
	intercept: Intercept | undefined;
	/** Ends every service and opens the same database again, as a new start of the hub does. */
	restart(): Promise<void>;
	online<T>(work: () => Promise<T>): Promise<T>;
	addAccount(accountId?: string): { accountId: string; reference: string; token: string };
	snapshot(change?: SnapshotChange): CurrentSendSnapshotV1;
	issue(
		change?: SnapshotChange,
		claim?: Partial<GmailSendClaim>,
	): Promise<{ attemptId: string; outboxId: string; snapshot: CurrentSendSnapshotV1 }>;
	/** Leaves one attempt uncertain; `arrived` tells whether Gmail took the message first. */
	uncertain(
		change?: SnapshotChange,
		arrived?: boolean,
	): Promise<{ attemptId: string; outboxId: string }>;
	close(): Promise<void>;
}
export interface SnapshotChange {
	readonly accountId?: string;
	readonly to?: readonly string[];
	readonly cc?: readonly string[];
	readonly subject?: string;
	readonly text?: string;
	readonly threadId?: string;
	readonly inReplyTo?: string;
	readonly references?: readonly string[];
}

const source = path.resolve(import.meta.dirname, "../../src");
export const GMAIL_SEND_NAMESPACES: Readonly<Record<string, string>> = {
	credentials: path.join(source, "credentials/migrations"),
	tickets: path.join(source, "outbox/migrations"),
	gmailsends: GMAIL_SEND_MIGRATIONS,
};

/** Real storage, tickets, TLS and network path; only Gmail itself is the synthetic fake. */
export async function gmailFixture(
	options: {
		readonly refresh?: CredentialRefresh;
		readonly expiresInMs?: number;
		readonly gmail?: Partial<GmailOptions>;
		/** A store whose owner keeps and closes it; it needs GMAIL_SEND_NAMESPACES. */
		readonly base?: {
			readonly store: HubStore;
			readonly audit: AuditChain;
			readonly key: MasterKey;
		};
	} = {},
): Promise<GmailFixture> {
	requireLoopbackNetworkGuard().assertActive();
	const tls = await createTlsFixture(["gmail.googleapis.com"]),
		dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-gmail-send-")),
		key = options.base?.key ?? new MasterKey(randomBytes(32)),
		auditKey = key.derive("audit"),
		audit = options.base?.audit ?? new AuditChain(auditKey);
	auditKey.fill(0);
	const storeOptions = {
		filename: path.join(dir, "hub.db"),
		nativeBinding,
		masterKey: key,
		migrations: { audit: path.join(migrations, "audit"), ...GMAIL_SEND_NAMESPACES },
	};
	const created = options.base?.store ?? new HubStore({ ...storeOptions, create: true });
	if (!options.base)
		for (const namespace of Object.keys(storeOptions.migrations)) await created.migrate(namespace);
	const time = new ManualTime(),
		tokens = new Set<string>(),
		modes = new Map<string, "full" | "read_only">();
	const addAccount = (accountId = newId()) => {
		const token = `DYTEST-${randomBytes(24).toString("hex")}`,
			reference = fixture.store.write((tx) =>
				fixture.vault.createInTransaction(
					tx,
					{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
					{
						kind: "gmail-oauth",
						accessToken: token,
						refreshToken: `DYTEST-${randomBytes(24).toString("hex")}`,
						expiresAt: Date.now() + (options.expiresInMs ?? 3_600_000),
					},
				),
			);
		tokens.add(token);
		modes.set(accountId, "full");
		return { accountId, reference, token };
	};
	const fake = createGmailFake({
			accessGrant: (value) =>
				tokens.has(value)
					? { scopes: [GMAIL_MODIFY_SCOPE], expiresAt: time.wall + 3_600_000 }
					: undefined,
			clock: { now: () => time.wall },
			...options.gmail,
		}),
		wire: WireRequest[] = [],
		state: { intercept: Intercept | undefined } = { intercept: undefined };
	const deliver = (request: WireRequest): Promise<Response> =>
		fake.fetch(
			new Request(`https://gmail.googleapis.com${request.path}`, {
				method: request.method,
				headers: {
					authorization: request.authorization ?? "",
					...(request.contentType ? { "content-type": request.contentType } : {}),
				},
				...(request.body.length > 0 ? { body: new Uint8Array(request.body) } : {}),
			}),
		);
	const server: Server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
		void (async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk as Buffer);
			const request: WireRequest = {
				method: req.method ?? "",
				path: req.url ?? "",
				authorization: req.headers.authorization,
				contentType: req.headers["content-type"],
				body: Buffer.concat(chunks),
			};
			wire.push(request);
			res.setHeader("date", new Date(time.wall).toUTCString());
			if (await state.intercept?.(request, res, req.socket)) return;
			const answer = await deliver(request);
			res.statusCode = answer.status;
			for (const [name, value] of answer.headers)
				if (name === "content-type" || name === "retry-after") res.setHeader(name, value);
			res.end(Buffer.from(await answer.arrayBuffer()));
		})().catch(() => req.socket.destroy());
	});
	server.on("tlsClientError", () => undefined);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("fixture bind failed");
	const hooks: NetworkTestHooks = {
		ca: tls.ca,
		resolve: async () => [{ address: "8.8.8.8", family: 4 }],
		dial: () => ({ address: "127.0.0.1", family: 4, port: address.port }),
	};
	const services = (store: HubStore): GmailServices => {
		const vault = new CredentialVault(store, audit, key),
			ledger = new SendTicketLedger(store, audit, vault, key, time),
			storage = new SendTicketStorage(store, audit, vault, key, time),
			sends = new GmailSends(store, audit, vault, key, time),
			networkPolicy = { deniedAddresses: [], deniedPorts: [] },
			budget = new GmailUnitBudget(time),
			pacing = new GmailPacing(time, (id) => sends.lastActivity(id)),
			reader = createGmailReader({
				store,
				vault,
				refresh:
					options.refresh ??
					(async () => {
						throw new Error("DYTEST no refresh");
					}),
				networkPolicy,
				budget,
				clock: time,
			}),
			transport = createNativeHttpSendTransport({ ledger, vault, networkPolicy, clock: time }),
			sender = createGmailSender({
				ledger,
				transport,
				sends,
				reader,
				modes: { mode: (id) => modes.get(id) ?? "unavailable" },
				budget,
				pacing,
				clock: time,
				jitterMs: () => 0,
			});
		return { store, vault, ledger, storage, sends, reader, transport, pacing, sender };
	};
	const stop = async (): Promise<void> => {
		const { sender, reader, transport, sends, storage, ledger, store } = fixture;
		sender.close();
		await sender.drain();
		await reader.drain();
		await transport.drain();
		sends.destroy();
		storage.destroy();
		ledger.destroy();
		if (!options.base) store.close();
	};
	const snapshot = (change: SnapshotChange = {}): CurrentSendSnapshotV1 => ({
		v: 1,
		hub: "d".repeat(64),
		epoch: 3,
		outbox: newId(),
		account: change.accountId ?? fixture.accountId,
		conversation: null,
		kind: "email",
		email: {
			from: OWNER,
			to: change.to ?? ["recipient@example.test"],
			cc: change.cc ?? [],
			bcc: [],
			subject: change.subject ?? "DYTEST subject",
			...(change.threadId === undefined ? {} : { threadId: change.threadId }),
			...(change.inReplyTo === undefined ? {} : { inReplyTo: change.inReplyTo }),
			references: change.references ?? [],
		},
		body: { text: change.text ?? "DYTEST body", footer: "DYTEST footer" },
		attachments: [],
		schedule: { kind: "now" },
		source: { draft: newId(), rev: 1, authors: [{ kind: "owner", id: newId() }] },
	});
	const issue = async (change: SnapshotChange = {}, claim: Partial<GmailSendClaim> = {}) => {
		const approved = snapshot(change),
			prepared = await prepareGmailSend({
				snapshot: approved,
				attachments: [],
				nowMs: time.wall,
			});
		// Only storage writes issue these tickets; no approval or device is made up here.
		fixture.store.write((tx) =>
			fixture.sends.issueInTransaction(
				tx,
				{
					outboxId: approved.outbox,
					accountId: approved.account,
					instanceId: newId(),
					credentialReference: fixture.reference,
					credentialGeneration: 1,
					epoch: approved.epoch,
					contentHash: contentHash(approved),
					flagsHash: "f".repeat(64),
					notBefore: null,
					deliverBy: time.wall + 600_000,
					...claim,
				},
				prepared,
			),
		);
		const attemptId = fixture.ledger.getAttempt(approved.outbox)?.id;
		if (attemptId === undefined) throw new Error("DYTEST attempt required");
		return { attemptId, outboxId: approved.outbox, snapshot: approved };
	};
	const fixture: GmailFixture = {
		...services(created),
		audit,
		key,
		time,
		fake,
		wire,
		accountId: "",
		reference: "",
		token: "",
		modes,
		get intercept() {
			return state.intercept;
		},
		set intercept(value) {
			state.intercept = value;
		},
		online: (work) => withNetworkTestHooks(hooks, work),
		addAccount,
		snapshot,
		issue,
		async uncertain(change = {}, arrived = false) {
			time.advance(fixture.pacing.waitMs(change.accountId ?? fixture.accountId));
			const issued = await issue(change),
				before = state.intercept;
			state.intercept = async (request, _response, socket) => {
				if (arrived && !(await deliver(request)).ok) throw new Error("DYTEST mail not taken");
				socket.destroy();
				return true;
			};
			const report = await fixture.online(() =>
				fixture.sender.send(issued.attemptId, { retryAttempt: 0 }, new AbortController().signal),
			);
			state.intercept = before;
			if (report.state !== "UNKNOWN") throw new Error("DYTEST uncertain attempt required");
			return issued;
		},
		async restart() {
			await stop();
			Object.assign(fixture, services(new HubStore(storeOptions)));
		},
		async close() {
			await stop();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (!options.base) {
				audit.destroy();
				key.destroy();
			}
			tls.key.fill(0);
			rmSync(dir, { recursive: true, force: true });
			requireLoopbackNetworkGuard().assertActive();
		},
	};
	return Object.assign(fixture, addAccount());
}
