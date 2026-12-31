import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { Socket } from "node:net";
import type { GmailFake } from "@draftyak/fakes";
import type { SendReview } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import type { DraftSendResult, ReplyDraftResult } from "@draftyak/protocol/inbox-api";
import type { Schedule } from "@draftyak/protocol/snapshot";
import { vi } from "vitest";
import type { NativeApiRouter } from "../../src/api/router.ts";
import type { GmailSendChannel } from "../../src/channels/gmail/send-services.ts";
import type { ChallengeService as Challenges } from "../../src/identity/challenges.ts";
import type { SendChannelParts, SendPath } from "../../src/lifecycle/send-path.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { HubLifecycle } from "../../src/lifecycle/state.ts";
import type { NativeGmailSendReceiptData } from "../../src/outbox/gmail-receipt.ts";
import type { NetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import type { NativeFixture, TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { FakeClock as TestClock } from "../kernel/fake-clock.ts";

requireLoopbackNetworkGuard();
const [
	{ createGmailFake, GMAIL_MODIFY_SCOPE },
	{ canonicalize },
	{ renderLocalWallTime },
	{ requiredAckCodes },
	{ NativeAccounts },
	{ openNativeDeviceApi },
	{ createNativeApiRouter },
	{ GmailAccountClients },
	{ openGmailSendChannel },
	{ CredentialVault },
	{ NativeDraftRevisions },
	{ EventLog },
	{ ChallengeService },
	{ WorkDatabase },
	{ systemClock },
	HubSessions,
	{ createHubLifecycle },
	{ withOwnOutbox },
	{ createNativeProposalProviders },
	{ destroyNativeOutboxProposals, NativeOutboxProposals },
	{ SendApprovalVerifier },
	{ withNetworkTestHooks },
	{ bootstrap, device, owner },
	{ mailbox },
	{ FakeClock },
	{ closeSessionTransport, nativeBinding, sessionFixture, sessionTransport },
	{ http, reply },
	{ envelope },
	{ approvedPlugins },
	{ createTlsFixture },
] = await Promise.all([
	import("@draftyak/fakes"),
	import("@draftyak/protocol/jcs"),
	import("@draftyak/protocol/schedule"),
	import("@draftyak/protocol/statements"),
	import("../../src/accounts/records.ts"),
	import("../../src/api/device/context.ts"),
	import("../../src/api/router.ts"),
	import("../../src/channels/gmail/connection/account-clients.ts"),
	import("../../src/channels/gmail/send-runtime.ts"),
	import("../../src/credentials/vault.ts"),
	import("../../src/drafts/revisions.ts"),
	import("../../src/events/log.ts"),
	import("../../src/identity/challenges.ts"),
	import("../../src/jobs/database.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/lifecycle/session.ts"),
	import("../../src/lifecycle/state.ts"),
	import("../../src/outbox/own-outbox.ts"),
	import("../../src/outbox/proposal-providers.ts"),
	import("../../src/outbox/propose.ts"),
	import("../../src/outbox/verifier.ts"),
	import("../../src/plugins/broker/network/test-context.ts"),
	import("../authz/native-fixture.ts"),
	import("../drafts/mailbox-fixture.ts"),
	import("../kernel/fake-clock.ts"),
	import("../lifecycle/session-helpers.ts"),
	import("../m4-device-routes/standings.ts"),
	import("../m4-pending-admin/fixture.ts"),
	import("../plugins/activation/approved-plugins.ts"),
	import("../plugins/broker/tls-fixture.ts"),
]);

export const SECOND = 1_000;
export const MINUTE = 60_000;
export const HOUR: number = 60 * MINUTE;
const BASE = "/gmail/v1/users/me";
const SUBJECT = "Re: DYTEST question";
/** As the desktop app opens it. */
const DESKTOP = Object.freeze({
	testUpstreams: false,
	runtimeMode: "sidecar",
	footerPolicy: Object.freeze({ footer: "" }),
} as const);
/** One TLS identity for the whole file; its key never leaves the memory. */
const tls = await createTlsFixture(["oauth2.googleapis.com", "gmail.googleapis.com"]);

export interface GoogleClient {
	readonly clientId: string;
	readonly clientSecret: string | null;
}
export interface GoogleRequest {
	/** Whose mailbox it is about, by the token it names. */
	readonly address: string | undefined;
	readonly method: string;
	/** Without the common start of all Gmail paths. */
	readonly path: string;
	readonly body: Buffer;
}
/** Another end of a request: no answer yet, none although it was done, or this one. */
export type Fate = "hold" | "lose" | { readonly status: number; readonly body: unknown };
interface GoogleMailbox {
	readonly address: string;
	readonly client: GoogleClient;
	readonly refreshToken: string;
	readonly gmail: GmailFake;
}
export const isExchange = ({ path }: GoogleRequest): boolean => path === "/token";
export const isSend = ({ path }: GoogleRequest): boolean => path.startsWith("/messages/send?");

/** Google as the hub meets it: the token endpoint and a Gmail fake for each mailbox. */
export class Google {
	readonly requests: GoogleRequest[] = [];
	fate: (request: GoogleRequest) => Fate | undefined = () => undefined;
	/** Whether the computer has no network, so that no name can be looked up. */
	isOffline = false;
	readonly #now: () => number;
	readonly #mailboxes: GoogleMailbox[] = [];
	readonly #tokens = new Map<string, GoogleMailbox>();
	readonly #server = createServer({ key: tls.key, cert: tls.cert });
	readonly #open = new Set<Socket>();
	readonly #held = new Set<Socket>();
	#dialled = 0;
	#accepted = 0;
	#hooks: NetworkTestHooks = {};

	constructor(now: () => number) {
		this.#now = now;
	}
	async listen(): Promise<void> {
		const server = this.#server;
		server.on("tlsClientError", () => undefined);
		server.on("connection", (socket) => {
			this.#accepted++;
			this.#open.add(socket);
			socket.once("close", () => this.#open.delete(socket));
		});
		server.on("request", (request, response) => {
			void this.#handle(request, response).catch(() => request.socket.destroy());
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("DYTEST bind failed");
		this.#hooks = {
			ca: tls.ca,
			resolve: async () => {
				if (this.isOffline) throw new Error("DYTEST offline");
				return [{ address: "8.8.8.8", family: 4 }];
			},
			dial: () => {
				this.#dialled++;
				return { address: "127.0.0.1", family: 4, port: address.port };
			},
		};
	}
	/** Runs work whose connections to Google end here. */
	online<T>(work: () => T): T {
		return withNetworkTestHooks(this.#hooks, work);
	}
	/** A mailbox whose owner has signed in with this client. */
	connect(address: string, client: GoogleClient): GoogleMailbox & { readonly accessToken: string } {
		const mailbox: GoogleMailbox = {
			address,
			client,
			refreshToken: `DYTEST-refresh-${this.#mailboxes.length}`,
			gmail: createGmailFake({
				accessGrant: (token) =>
					this.#tokens.get(token) === mailbox
						? { scopes: [GMAIL_MODIFY_SCOPE], expiresAt: this.#now() + HOUR }
						: undefined,
				clock: { now: this.#now },
			}),
		};
		this.#mailboxes.push(mailbox);
		return { ...mailbox, accessToken: this.#issue(mailbox) };
	}
	/** Fresh tokens for an owner who signs in again. */
	reconnect(address: string): { readonly accessToken: string; readonly refreshToken: string } {
		const mailbox = this.#mailboxes.find((one) => one.address === address);
		if (!mailbox) throw new Error("DYTEST mailbox missing");
		return { accessToken: this.#issue(mailbox), refreshToken: mailbox.refreshToken };
	}
	#issue(mailbox: GoogleMailbox): string {
		const token = `DYTEST-access-${this.#tokens.size}`;
		this.#tokens.set(token, mailbox);
		return token;
	}
	#exchange(form: URLSearchParams, mailbox: GoogleMailbox | undefined): Response {
		if (
			!mailbox ||
			form.get("client_id") !== mailbox.client.clientId ||
			form.get("client_secret") !== mailbox.client.clientSecret
		)
			return Response.json({ error: "invalid_client" }, { status: 401 });
		return Response.json({
			access_token: this.#issue(mailbox),
			expires_in: 3_600,
			token_type: "Bearer",
		});
	}
	async #handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of incoming) chunks.push(chunk as Buffer);
		const { method = "", url = "", headers, socket } = incoming,
			body = Buffer.concat(chunks),
			form = new URLSearchParams(url === "/token" ? body.toString() : ""),
			mailbox =
				url === "/token"
					? this.#mailboxes.find(({ refreshToken }) => refreshToken === form.get("refresh_token"))
					: this.#tokens.get(headers.authorization?.slice("Bearer ".length) ?? ""),
			path = url.slice(url.includes(BASE) ? url.indexOf(BASE) + BASE.length : 0),
			request: GoogleRequest = { address: mailbox?.address, method, path, body };
		this.requests.push(request);
		const fate = this.fate(request);
		if (fate === "hold") {
			this.#held.add(socket);
			socket.once("close", () => this.#held.delete(socket));
			return;
		}
		let answer: Response | undefined;
		if (typeof fate === "object") answer = Response.json(fate.body, { status: fate.status });
		else if (url === "/token") answer = this.#exchange(form, mailbox);
		else if (path.startsWith("/profile"))
			answer = Response.json({ emailAddress: mailbox?.address });
		else
			answer = await mailbox?.gmail.fetch(
				new Request(`https://gmail.googleapis.com${url}`, {
					method,
					headers: {
						authorization: headers.authorization ?? "",
						"content-type": headers["content-type"] ?? "",
					},
					...(body.length > 0 && { body: new Uint8Array(body) }),
				}),
			);
		if (!answer || fate === "lose") {
			socket.destroy();
			return;
		}
		response.writeHead(answer.status, {
			date: new Date(this.#now()).toUTCString(),
			"content-type": answer.headers.get("content-type") ?? "application/json",
		});
		response.end(Buffer.from(await answer.arrayBuffer()));
	}
	/** The hub's requests to send, by mailbox. */
	sends(address?: string): readonly GoogleRequest[] {
		return this.requests.filter(
			(request) => isSend(request) && (address === undefined || request.address === address),
		);
	}
	/** Connections of the hub that nobody has closed yet. */
	get connections(): number {
		return this.#open.size;
	}
	/** Waits until no request is under way, for real: the network doesn't follow the test's clock. */
	async quiet(): Promise<void> {
		for (let idle = 0, turns = 0; idle < 6; turns++) {
			if (turns > 100_000) throw new Error("DYTEST network never quiet");
			await new Promise((resolve) => setImmediate(resolve));
			const isBusy = this.#dialled > this.#accepted || this.#open.size > this.#held.size;
			idle = isBusy ? 0 : idle + 1;
		}
	}
	async close(): Promise<void> {
		this.#server.closeAllConnections();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
	}
}

export const DESKTOP_CLIENT: GoogleClient = Object.freeze({
	clientId: "DYTEST-client",
	clientSecret: "DYTEST-client-secret",
});
export interface MailboxOptions {
	readonly address: string;
	readonly client?: GoogleClient;
	/** An account of the email channel that never signed in with Google. */
	readonly noTokens?: boolean;
}
/** A connected mailbox with one stored mail, the same in the hub and at Google. */
export interface ConnectedMailbox {
	readonly address: string;
	readonly account: Account;
	readonly messageId: string;
	readonly threadId: string;
	readonly gmail: GmailFake;
}
export interface SentItem {
	readonly id: string;
	readonly draftId: string;
}
interface Run {
	readonly lifecycle: HubLifecycle;
	readonly port: number;
	readonly path: SendPath;
	readonly parts: SendChannelParts;
	readonly channel: GmailSendChannel;
	readonly errors: readonly string[];
	readonly device: TestDevice;
	readonly router: NativeApiRouter;
	readonly approvals: Approvals;
	readonly native: NativeFixture;
}
interface Approvals {
	readonly challenges: Challenges;
	close(): void;
}
/** The approval of a send, as the hub's own services check it, with the facts of the whole hub. */
function approvalsOf(session: HubSession, native: NativeFixture): Approvals {
	const { store, audit, devices, identity, pins } = session,
		{ key, authorizer } = native,
		clock = systemClock,
		facts = createNativeProposalProviders(session, key, DESKTOP.footerPolicy),
		revisions = new NativeDraftRevisions(store, audit, key, clock),
		target = new NativeOutboxProposals(
			store,
			audit,
			key,
			revisions,
			devices,
			authorizer,
			identity,
			clock,
			{},
			facts.providers,
		),
		send = new SendApprovalVerifier(store, audit, devices, authorizer, {
			identity,
			target,
			masterKey: key,
			clock,
		}),
		challenges = new ChallengeService(store, audit, pins, devices, authorizer, {
			identity,
			send,
			clock,
		});
	return {
		challenges,
		close(): void {
			challenges.lock();
			send.lock();
			destroyNativeOutboxProposals(target);
			revisions.destroy();
			facts.close();
		},
	};
}

/** At a full minute this many minutes from now, as the owner chooses it in the app. */
export function inMinutes(minutes: number): Extract<Schedule, { kind: "at" }> {
	const zone = "America/Chicago",
		notBefore = Math.ceil(Date.now() / MINUTE + minutes) * MINUTE;
	return {
		kind: "at",
		notBefore,
		zone,
		localWallTime: renderLocalWallTime(notBefore, zone),
		latenessSec: 900,
		holdIfNewInbound: true,
	};
}

/**
 * The whole hub over a real data folder: its own store, device listener and send path. The owner's
 * device talks to it over mutual TLS, and only Google is synthetic. The send path's time is the
 * test's own.
 */
export class RuntimeHub {
	readonly clock: TestClock = new FakeClock(Date.now());
	/** How far Google's clock is ahead of the hub's. */
	googleAheadMs = 0;
	readonly google: Google = new Google(() => this.clock.wall + this.googleAheadMs);
	readonly mailboxes: ConnectedMailbox[] = [];
	readonly #files = sessionFixture("draftyak-gmail-runtime-");
	#device: TestDevice | undefined;
	#run: Run | undefined;

	/** A hub whose owner has connected these mailboxes. It isn't running yet. */
	static async open(...options: readonly MailboxOptions[]): Promise<RuntimeHub> {
		const hub = new RuntimeHub();
		await hub.google.listen();
		await hub.#prepare(options);
		return hub;
	}
	async #prepare(options: readonly MailboxOptions[]): Promise<void> {
		const key = this.#files.key(),
			session = await this.#files.open({ masterKey: key }),
			{ store, audit, devices, identity } = session;
		for (const namespace of [
			"content",
			"rawcontent",
			"chatcontent",
			"replysources",
			"gmailcredentials",
			"gmailconnections",
		])
			await store.migrate(namespace);
		const native = await sessionTransport(session, key, this.#files.folder),
			vault = new CredentialVault(store, audit, key);
		try {
			this.#device = await bootstrap(native);
			const ownerUserId = owner(native),
				plugins = await approvedPlugins({ store, audit, devices }),
				pluginInstanceId = await plugins.switchOn("email");
			await plugins.close();
			for (const { address, client = DESKTOP_CLIENT, noTokens = false } of options) {
				const box = mailbox({ store, audit, devices, key, ownerUserId, pluginInstanceId }, address),
					{ id, userId } = box.account,
					{ gmail, accessToken, refreshToken } = this.google.connect(address, client),
					clients = new GmailAccountClients({
						store,
						vault,
						database: box.database,
						events: box.events,
						audit,
						withOutbox: (work) =>
							withOwnOutbox(
								{ store, audit, devices, identity, masterKey: key, clock: systemClock },
								work,
							),
						egressPolicy: { deniedAddresses: [], deniedPorts: [] },
					});
				if (!noTokens)
					box.database.write((scope) => {
						// Its token is about to end, so the first use has to exchange it.
						const tokens = { accessToken, refreshToken, expiresAt: Date.now() + MINUTE };
						clients.credentials.createInTransaction(scope, id, userId, {
							kind: "gmail-oauth",
							...tokens,
						});
						clients.bindInTransaction(scope, id, client, { kind: "hub", id: null });
					});
				const internalDate = Date.now() - HOUR,
					from = "Sender <sender@example.invalid>",
					messageIdHeader = "Message-ID: <question@mail.example>",
					{ messageId, providerId, threadId } = await box.receive({
						from,
						subject: SUBJECT,
						headers: [messageIdHeader],
						body: "DYTEST question",
						internalDate,
					});
				gmail.addMessage({
					id: providerId,
					threadId,
					internalDate,
					labelIds: ["INBOX"],
					raw: Buffer.from(
						[
							`From: ${from}`,
							`To: ${address}`,
							`Subject: ${SUBJECT}`,
							messageIdHeader,
							"Content-Type: text/plain; charset=UTF-8",
							"",
							"DYTEST question",
						].join("\r\n"),
					),
				});
				this.mailboxes.push({ address, account: box.account, messageId, threadId, gmail });
				box.destroy();
			}
		} finally {
			vault.destroy();
			await closeSessionTransport(native);
			await session.close();
		}
	}
	/** Opens the hub on its folder as the desktop app does, and starts sending. */
	async start(
		email: (parts: SendChannelParts) => GmailSendChannel = openGmailSendChannel,
	): Promise<Run> {
		if (this.#run) throw new Error("DYTEST hub already running");
		const { folder } = this.#files,
			lifecycle = createHubLifecycle({ clock: systemClock }),
			errors: string[] = [],
			actual = HubSessions.openHubSession;
		let session: HubSession | undefined;
		let parts: SendChannelParts | undefined, channel: GmailSendChannel | undefined;
		const opening = vi.spyOn(HubSessions, "openHubSession").mockImplementation(async (options) => {
			session = await actual(options);
			return session;
		});
		await this.google.online(async () => {
			const masterKey = this.#files.key(),
				context = await lifecycle
					.unlock(() => openNativeDeviceApi({ folder, nativeBinding, masterKey }, DESKTOP))
					.finally(() => opening.mockRestore()),
				path = context.startSending({
					lifecycle,
					clock: this.clock,
					channels: {
						email(given) {
							parts = given;
							channel = email(given);
							return channel;
						},
					},
					onError: (code) => errors.push(code),
				});
			if (!session || !parts || !channel) throw new Error("DYTEST channel missing");
			const { port } = context.endpoint,
				router = createNativeApiRouter(session, undefined, DESKTOP.footerPolicy),
				native = await sessionTransport(session, masterKey, folder),
				owned = await device(native, this.#device);
			this.#run = {
				lifecycle,
				port,
				path,
				parts,
				channel,
				errors,
				device: owned,
				router,
				approvals: approvalsOf(session, native),
				native,
			};
		});
		await this.google.quiet();
		return this.run;
	}
	get run(): Run {
		if (!this.#run) throw new Error("DYTEST hub not running");
		return this.#run;
	}
	/** Stops the hub as the app does when it quits. Its time goes on until everything has ended. */
	async stop(): Promise<{ readonly outstanding: number; readonly failures: number }> {
		const { lifecycle, path, native, approvals } = this.run;
		approvals.close();
		await closeSessionTransport(native);
		const stopped = lifecycle.stop("shutdown");
		void path.drain();
		let isEnded = false;
		void stopped.finally(() => {
			isEnded = true;
		});
		while (!isEnded) {
			this.clock.advance(SECOND);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		this.#run = undefined;
		return stopped;
	}
	/**
	 * Lets time pass in steps, and every request on the way get its answer. A claim may take five
	 * seconds of this time, so a step of that length cuts off the one that is under way.
	 */
	async pass(ms: number, stepMs: number = SECOND): Promise<void> {
		for (let left = ms; left > 0; left -= stepMs) {
			this.clock.advance(Math.min(left, stepMs));
			await this.google.quiet();
		}
	}
	/** Until this time, and a few seconds for the claim and the request. */
	passUntil(at: number): Promise<void> {
		return this.pass(at - this.clock.wall + 5 * SECOND);
	}

	/** What the owner's device reads over mutual TLS before the approval. */
	async #review(id: string): Promise<SendReview> {
		const { port, device: owned } = this.run,
			request = http(port, "GET", `/device/v1/outbox/${id}/snapshot`),
			{ status, body } = await reply(port, owned, request);
		if (status !== "200") throw new Error(`DYTEST review: ${status} ${body}`);
		return JSON.parse(body);
	}
	/** The listener doesn't serve drafts yet, so the device's requests go to their router. */
	drafts<T>(method: "GET" | "POST", target: string, body?: unknown): T {
		const { router, device: owned } = this.run,
			bytes = body === undefined ? undefined : Buffer.from(canonicalize(body)),
			given = router.dispatch(owned.peer, method, `/api/v1/${target}`, bytes),
			answer = Buffer.from(given.body).toString("utf8");
		if (given.status !== 200)
			throw new Error(`DYTEST ${method} ${target}: ${given.status} ${answer}`);
		return JSON.parse(answer);
	}
	/**
	 * The device starts a reply, saves it, asks for its send, reads it and approves it with its
	 * signature and the PIN. The listener can't check a send's facts yet, so the approval goes to the
	 * services behind it.
	 */
	async approve(
		{ messageId }: ConnectedMailbox,
		schedule: Schedule = { kind: "now" },
	): Promise<SentItem> {
		const started = this.drafts<ReplyDraftResult>("POST", `messages/${messageId}/drafts`, {
			mode: "reply",
		});
		if (started.outcome === "refused") throw new Error("DYTEST reply refused");
		const { draft, revision } = started.current,
			target = `drafts/${draft.id}`;
		this.drafts("POST", `${target}/revisions`, {
			expectedRev: revision.rev,
			content: { ...revision.content, body: "DYTEST answer" },
		});
		const asked = this.drafts<DraftSendResult>("POST", `${target}/send-requests`, {
			expectedRev: revision.rev + 1,
			schedule,
		});
		if (asked.kind !== "waiting") throw new Error(`DYTEST send ${JSON.stringify(asked)}`);
		const { id } = asked.item,
			{ flags } = await this.#review(id),
			{ device: owned, approvals, path } = this.run,
			// The listener does this around each request: sending then looks at once at what changed.
			settled = path.watch(),
			challenge = approvals.challenges.issue(owned.peer, {
				kind: "approval.send.v1",
				id,
				flagsAcked: requiredAckCodes(flags),
			});
		await approvals.challenges.accept(owned.peer, challenge.kind, envelope(challenge, owned));
		settled();
		return { id, draftId: draft.id };
	}

	/** What the owner is shown about the item. */
	state({ id }: SentItem): { readonly state: unknown; readonly reason: unknown } {
		const { outbox } = this.run.parts,
			record = outbox.write((tx) => outbox.get(tx, id));
		return { state: record?.state, reason: record?.stateReason };
	}
	hold({ id }: SentItem): string | undefined {
		return this.run.path.holds().find(({ outboxId }) => outboxId === id)?.kind;
	}
	receipt({ id }: SentItem): NativeGmailSendReceiptData | undefined {
		const { attempts } = this.run.parts;
		return attempts.read((tx) => {
			const row = attempts.find(tx, "outbox_id", id);
			return row && attempts.gmailReceipt(tx, row);
		});
	}
	/** Changes the stored account, as the hub's own services do. */
	change({ account }: ConnectedMailbox, changes: Partial<Account>): number {
		const { store, audit, ownerUserId } = this.run.parts,
			database = new WorkDatabase(store),
			accounts = new NativeAccounts(database, new EventLog(database, Date.now), audit, Date.now);
		return database.write((scope) => {
			const current = accounts.get(scope, ownerUserId, account.id);
			if (!current) throw new Error("DYTEST account missing");
			const next = { ...current.account, ...changes } as Account;
			return accounts.replace(scope, next, current.generation).generation;
		});
	}
	/** Stores a new sign-in, as the connection of a mailbox does. */
	signIn({ address, account }: ConnectedMailbox): void {
		const { store, vault, audit } = this.run.parts,
			database = new WorkDatabase(store),
			clients = new GmailAccountClients({
				store,
				vault,
				database,
				audit,
				events: new EventLog(database, Date.now),
				withOutbox: () => {
					throw new Error("DYTEST no outbox");
				},
				egressPolicy: { deniedAddresses: [], deniedPorts: [] },
			});
		database.write((scope) =>
			clients.credentials.replaceInTransaction(scope, account.id, {
				kind: "gmail-oauth",
				...this.google.reconnect(address),
				expiresAt: this.clock.wall + HOUR,
			}),
		);
	}
	async close(): Promise<void> {
		if (this.#run) await this.stop();
		await this.google.close();
		await this.#files.remove();
		requireLoopbackNetworkGuard().assertActive();
	}
}
