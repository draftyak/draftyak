import { timingSafeEqual } from "node:crypto";
import type { AdminAccountConnectSubject } from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import {
	checkAuthorizationCode,
	checkLoopbackRedirectUri,
	type GmailFlowAuthorization,
	type GmailFlowClientRequest,
	type GmailFlowRelayRequest,
} from "@draftyak/protocol/oauth-relay";
import { type EndAccountSends, NativeAccounts } from "../../../accounts/records.ts";
import type { AuditChain } from "../../../audit/chain.ts";
import type { Authorizer } from "../../../authz/authorizer.ts";
import { AuthzError } from "../../../authz/errors.ts";
import type { NativeDevicePeer } from "../../../authz/native-peer.ts";
import type { CredentialValue, CredentialVault } from "../../../credentials/vault.ts";
import { EventLog } from "../../../events/log.ts";
import type { AdminAcceptContext, AdminAcceptedFacts } from "../../../identity/challenges-admin.ts";
import type { DeviceGrant } from "../../../identity/devices.ts";
import { WorkDatabase, type WorkScope } from "../../../jobs/database.ts";
import { MAX_WAIT_MS, systemClock, type TimerClock } from "../../../kernel/clock.ts";
import { newId } from "../../../kernel/ids.ts";
import { endNativeAccountSends } from "../../../outbox/void-triggers.ts";
import type { EgressPolicy } from "../../../plugins/broker/network/index.ts";
import type { HubStore, SqlReader, SqlTransaction } from "../../../store/store.ts";
import { type GmailAccountClientOptions, GmailAccountClients } from "./account-clients.ts";
import { FlowAccounts, type GmailInstallation } from "./flow-accounts.ts";
import {
	connectFlow,
	type FlowRow,
	failFlow,
	flowOutcome,
	insertFlow,
	interruptFlows,
	latestFlow,
	moveFlow,
	settleFlow,
} from "./flow-rows.ts";
import {
	GMAIL_FLOW_TTL_MS,
	type GmailFlowCleanup,
	GmailFlowError,
	type GmailFlowPhase,
	type GmailFlowReason,
	type GmailFlowStatus,
	readFlowId,
	readFlowStart,
	refuseFlow,
} from "./flow-values.ts";
import {
	authorizationUrl,
	createFlowProof,
	type FlowProof,
	type GmailFlowClient,
	readCallback,
	readFlowClient,
	scopesAllowed,
} from "./google-oauth.ts";
import type { CodeExchange, GoogleSignInRequests } from "./google-requests.ts";
import { listenForCallback } from "./host-callback.ts";

const KIND = "account.connect";
type Tokens = Extract<CredentialValue, { kind: "gmail-oauth" }>;
type Actor = Parameters<AuditChain["append"]>[1]["actor"];
const HUB: Actor = Object.freeze({ kind: "hub", id: null });

export interface GmailInstallations {
	/** The installed and switched-on Gmail plugin instance, if there is one now. */
	current(sql: SqlReader): GmailInstallation | undefined;
}
export interface GmailConnectApprovals {
	/** Spends the owner's PIN approval of an `account.connect` review inside this transaction. */
	consume(context: AdminAcceptContext, sql: SqlTransaction, scope: WorkScope): AdminAcceptedFacts;
}
export interface GmailSignInOptions {
	readonly store: HubStore;
	readonly vault: CredentialVault;
	readonly audit: AuditChain;
	readonly authorizer: Authorizer;
	readonly google: Pick<GoogleSignInRequests, "exchange" | "address" | "revoke">;
	readonly egressPolicy: EgressPolicy;
	readonly withOutbox: GmailAccountClientOptions["withOutbox"];
	/** A flow can't end in a connection without both of these, so none starts without them. */
	readonly installations?: GmailInstallations | undefined;
	readonly approvals?: GmailConnectApprovals | undefined;
	readonly clock?: TimerClock;
}
/** What the owner is asked to approve once Google has answered. */
export interface GmailConnectReview {
	readonly flowId: string;
	readonly subject: AdminAccountConnectSubject;
	readonly digest: string;
	/** The flow's generation: an approval fits no other flow. */
	readonly version: number;
	readonly expiresAt: number;
	readonly remainingMs: number;
}

/** The flow in progress, or the last one until the next starts. Its secrets are only here. */
interface Flow {
	readonly row: FlowRow;
	readonly device: DeviceFacts;
	readonly installation: GmailInstallation;
	readonly startedMono: number;
	/** Aborted when the flow ends: stops its timer and its loopback listener. */
	readonly over: AbortController;
	phase: GmailFlowPhase;
	reason: GmailFlowReason | null;
	cleanup: GmailFlowCleanup;
	client: GmailFlowClient | undefined;
	redirectUri: string | undefined;
	proof: FlowProof | undefined;
	url: string | undefined;
	address: string | undefined;
	tokens: Tokens | undefined;
	/** What Google may have permitted: a token to revoke, null if none reached the hub. */
	permission: string | null | undefined;
	/** A Google request of this flow is running. */
	busy: boolean;
	/** `complete` ran; whether its transaction was committed isn't known yet. */
	committing: boolean;
	/** False while the end of the flow couldn't be written to the database. */
	saved: boolean;
}

function isLive({ phase }: Flow): boolean {
	return phase !== "connected" && phase !== "failed";
}
type DeviceFacts = Pick<DeviceGrant, "deviceId" | "userId" | "epoch" | "approvalKey">;
function sameDevice(left: DeviceFacts, right: DeviceFacts): boolean {
	return (
		left.deviceId === right.deviceId &&
		left.userId === right.userId &&
		left.epoch === right.epoch &&
		left.approvalKey === right.approvalKey
	);
}
function sameText(left: string, right: string): boolean {
	const [a, b] = [Buffer.from(left), Buffer.from(right)];
	return a.length === b.length && timingSafeEqual(a, b);
}
function flowError(error: unknown): GmailFlowError {
	if (error instanceof GmailFlowError) return error;
	return new GmailFlowError(
		error instanceof AuthzError && error.code !== "UNAVAILABLE" ? "FORBIDDEN" : "UNAVAILABLE",
	);
}
function status(
	row: FlowRow,
	now: Pick<
		GmailFlowStatus,
		"phase" | "clientId" | "address" | "remainingMs" | "reason" | "cleanup"
	>,
): GmailFlowStatus {
	return Object.freeze({
		id: row.id,
		accountId: row.accountId,
		reconnect: row.reconnect === 1,
		alias: row.alias,
		mode: row.mode,
		historyLimitDays: row.historyLimitDays,
		disclosureVersion: row.disclosureVersion,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		...now,
	});
}

/**
 * The hub's Google sign-in for Gmail accounts: one flow at a time, from a device's request to the
 * owner's approved connection. The state, the PKCE verifier, the code and the tokens never leave it.
 */
export class GmailSignIn {
	readonly #options: GmailSignInOptions;
	readonly #clock: TimerClock;
	readonly #database: WorkDatabase;
	readonly #accounts: FlowAccounts;
	readonly #events: EventLog;
	/** What `complete` leaves for the end of the transaction it ran in. */
	readonly #last = new WeakMap<WorkScope, () => void>();
	readonly #closing = new AbortController();
	readonly #tasks = new Set<Promise<void>>();
	/** Each connected mailbox's client, and the refresh built on it. */
	readonly clients: GmailAccountClients;
	#flow: Flow | undefined;
	/** Set during the acceptance of a sign-in that takes the right to send from an account. */
	#endSends: EndAccountSends | undefined;

	constructor(options: GmailSignInOptions) {
		const { store, vault, audit, egressPolicy, withOutbox, clock = systemClock } = options;
		const now = (): number => clock.wallMs();
		this.#options = Object.freeze({ ...options });
		this.#clock = clock;
		this.#database = new WorkDatabase(store);
		const events = new EventLog(this.#database, now);
		this.#events = events;
		this.clients = new GmailAccountClients({
			store,
			vault,
			database: this.#database,
			events,
			audit,
			withOutbox,
			egressPolicy,
			now,
		});
		this.#accounts = new FlowAccounts(
			this.#database,
			new NativeAccounts(this.#database, events, audit, now, (sql, accountId) =>
				(this.#endSends ?? refuseFlow("UNAVAILABLE"))(sql, accountId),
			),
			this.clients,
		);
		this.#write((scope, sql) => {
			for (const left of interruptFlows(sql)) {
				if (left.reason === "interrupted") this.#audit(sql, left, "ended.interrupted", HUB);
				if (left.cleanup !== "none") this.#audit(sql, left, `cleanup.${left.cleanup}`, HUB);
				this.#changed(scope, left);
			}
		});
	}

	start(peer: NativeDevicePeer, raw: unknown): GmailFlowStatus {
		const input = readFlowStart(raw);
		return this.#run(() => {
			// Messages that were left waiting end only for a device that may connect accounts.
			this.#options.store.read((sql) => this.#admit(sql, peer));
			this.clients.credentials.endLeftSends();
			const previous = this.#flow;
			const flow = this.#write((scope, sql): Flow => {
				const grant = this.#admit(sql, peer);
				const { installations, approvals } = this.#options;
				const installation = approvals && installations?.current(sql);
				if (!installation) return refuseFlow("UNAVAILABLE");
				if (previous !== undefined) {
					// Until a revoke has been answered it could also end what a new flow is given.
					if (isLive(previous) || previous.busy) return refuseFlow("UNAVAILABLE");
					if (!previous.saved) this.#saveEnd(scope, sql, previous);
				}
				const createdAt = this.#clock.wallMs();
				const { deviceId, userId } = grant;
				const row = insertFlow(sql, {
					id: newId(createdAt),
					userId,
					deviceId,
					...this.#accounts.choose(scope, userId, input, installation, newId(createdAt)),
					createdAt,
					expiresAt: createdAt + GMAIL_FLOW_TTL_MS,
				});
				this.#audit(sql, row, "started", { kind: "device", id: deviceId });
				this.#changed(scope, row);
				return {
					row,
					device: grant,
					installation: Object.freeze({ ...installation }),
					startedMono: this.#clock.monotonicMs(),
					over: new AbortController(),
					phase: "awaiting-client",
					reason: null,
					cleanup: "none",
					client: undefined,
					redirectUri: undefined,
					proof: createFlowProof(),
					url: undefined,
					address: undefined,
					tokens: undefined,
					permission: undefined,
					busy: false,
					committing: false,
					saved: true,
				};
			});
			this.#flow = flow;
			this.#track(this.#watch(flow));
			return this.#status(flow);
		});
	}

	/** This device's newest flow, also after it ended; null when it never started one. */
	current(peer: NativeDevicePeer): GmailFlowStatus | null {
		return this.#run(() => {
			const flow = this.#newest(peer);
			return flow === undefined ? null : this.#status(flow);
		});
	}

	cancel(peer: NativeDevicePeer, raw: unknown): GmailFlowStatus {
		const flowId = readFlowId(raw);
		return this.#run(() => {
			const flow = this.#newest(peer);
			if (flow === undefined || ("row" in flow ? flow.row : flow).id !== flowId)
				return refuseFlow("NOT_FOUND");
			if ("row" in flow) this.#end(flow, "cancelled");
			return this.#status(flow);
		});
	}

	/** Binds the owner's own Google client and the desktop's loopback callback, once. */
	bindClient(peer: NativeDevicePeer, request: GmailFlowClientRequest): GmailFlowStatus {
		return this.#run(() => {
			const flow = this.#own(peer, request.flowId);
			const { redirectUri } = request;
			const client = readFlowClient(request.client);
			if (client === undefined || !checkLoopbackRedirectUri(redirectUri))
				return refuseFlow("INVALID_REQUEST");
			if (flow.phase !== "awaiting-client") return refuseFlow("STALE");
			flow.client = client;
			flow.redirectUri = redirectUri;
			flow.phase = "ready";
			return this.#status(flow);
		});
	}

	/** The Google address to open in the device's browser. Asking again returns the same one. */
	authorize(peer: NativeDevicePeer, raw: unknown): GmailFlowAuthorization {
		const flowId = readFlowId(raw);
		return this.#run(() => this.#authorization(this.#own(peer, flowId)));
	}

	/** Google's answer as the desktop's loopback callback received it. */
	relay(peer: NativeDevicePeer, request: GmailFlowRelayRequest): GmailFlowStatus {
		return this.#run(() => {
			const flow = this.#own(peer, request.flowId);
			const { state, code, redirectUri } = request;
			if (!checkAuthorizationCode(code)) return refuseFlow("INVALID_REQUEST");
			if (flow.phase !== "awaiting-google") return refuseFlow("STALE");
			if (redirectUri === flow.redirectUri && this.#isState(flow, state)) this.#present(flow, code);
			else this.#end(flow, "callback-refused");
			return this.#status(flow);
		});
	}

	/**
	 * For the hub computer's own console, which has no device identity: binds the client to a flow
	 * a device started and takes Google's answer on this computer's loopback address.
	 */
	async authorizeOnHost(flowId: string, rawClient: unknown): Promise<GmailFlowAuthorization> {
		const client = readFlowClient(rawClient) ?? refuseFlow("INVALID_REQUEST");
		const flow = this.#run(() => {
			const found = this.#flow;
			if (found?.row.id !== flowId) return refuseFlow("NOT_FOUND");
			if (found.phase !== "awaiting-client") return refuseFlow("STALE");
			found.client = client;
			found.phase = "ready";
			return found;
		});
		try {
			flow.redirectUri = await listenForCallback(
				flowId,
				(query) => this.#receive(flow, query),
				flow.over.signal,
			);
		} catch {
			if (!isLive(flow)) return refuseFlow("STALE");
			flow.client = undefined;
			flow.phase = "awaiting-client";
			return refuseFlow("UNAVAILABLE");
		}
		return this.#run(() => this.#authorization(flow));
	}

	/** Also after the flow ended: whoever still asks for its approval learns that it is stale. */
	keeps(accountId: string): boolean {
		return this.#flow?.row.accountId === accountId;
	}

	/** What `account.connect` asks the owner to approve for the flow's account. */
	review(peer: NativeDevicePeer, accountId: string): GmailConnectReview {
		return this.#run(() => {
			const flow = this.#flow;
			const found = this.#write((scope, sql) => {
				const grant = this.#admit(sql, peer);
				if (flow?.row.accountId !== accountId || !sameDevice(flow.device, grant))
					return refuseFlow("NOT_FOUND");
				if (flow.phase !== "review" || flow.address === undefined) return refuseFlow("STALE");
				const reason = this.#blocked(scope, sql, flow);
				const { row, installation, address } = flow;
				return {
					flow,
					reason,
					subject: reason ? undefined : this.#accounts.subject(scope, row, installation, address),
				};
			});
			if (found.reason) this.#end(found.flow, found.reason);
			if (found.subject === undefined) return refuseFlow("STALE");
			const { row } = found.flow;
			return Object.freeze({
				flowId: row.id,
				subject: found.subject,
				digest: jcsSha256(found.subject),
				version: row.generation,
				expiresAt: row.expiresAt,
				remainingMs: this.#remainingMs(found.flow),
			});
		});
	}

	/**
	 * The transaction an approval is accepted in, so that `complete` can share it. What still waits to
	 * be sent from an account that may only read from now on ends in it.
	 */
	write<T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T {
		const row = this.#flow?.row;
		if (row === undefined || row.reconnect === 0 || row.mode === "full") return this.#write(work);
		return this.#options.withOutbox((outbox) => {
			this.#endSends = endNativeAccountSends(outbox);
			try {
				return this.#write(work);
			} finally {
				this.#endSends = undefined;
			}
		});
	}

	/**
	 * Turns the approved flow into the connection: account, tokens and client in the caller's
	 * transaction, or none of them. Everything the owner approved is worked out again here.
	 * The tokens follow when the caller is done: replacing them stops a refresh that is running, and
	 * a later refusal would roll the tokens back but not the refresh.
	 */
	complete(scope: WorkScope, context: AdminAcceptContext): void {
		try {
			const sql = this.#database.sql(scope);
			const facts =
				this.#options.approvals?.consume(context, sql, scope) ?? refuseFlow("UNAVAILABLE");
			const flow = this.#flow;
			const { statement, deviceId, owner, epoch, approvalKey } = facts;
			if (
				this.#closing.signal.aborted ||
				flow?.phase !== "review" ||
				flow.committing ||
				flow.client === undefined ||
				flow.tokens === undefined ||
				flow.address === undefined ||
				facts.operationVersion !== flow.row.generation ||
				!sameDevice(flow.device, { deviceId, userId: owner, epoch, approvalKey })
			)
				refuseFlow("STALE");
			const { row, installation, address, client, tokens } = flow;
			const reason = this.#blocked(scope, sql, flow);
			if (reason !== undefined) {
				queueMicrotask(() => this.#end(flow, reason));
				refuseFlow("STALE");
			}
			const subject = this.#accounts.subject(scope, row, installation, address);
			if (statement.kind !== KIND || statement.digest !== jcsSha256(subject)) refuseFlow("STALE");
			const cleanup = this.#accounts.earlier(scope, row, client.clientId);
			if (!connectFlow(sql, row.id, row.generation, cleanup)) refuseFlow("STALE");
			const actor = Object.freeze({ kind: "device", id: deviceId } as const);
			this.#accounts.connect(scope, row, installation, { address, client }, actor);
			this.#audit(sql, row, "connected", actor);
			if (cleanup !== "none") this.#audit(sql, row, `cleanup.${cleanup}`, HUB);
			this.#checkApprover(sql, flow, facts.peer);
			this.#last.set(scope, () => {
				try {
					this.#accounts.storeTokens(scope, row, tokens);
				} catch (error) {
					throw flowError(error);
				}
			});
			flow.committing = true;
			queueMicrotask(() => this.#confirm(flow));
		} catch (error) {
			try {
				this.#database.abort(scope);
			} catch {
				/* A scope of another transaction stays refused. */
			}
			throw flowError(error);
		}
	}

	/** Stops timers, the listener and Google requests at once. A flow cut off here is recorded as
	 * interrupted when the hub next opens this service. */
	beginClose(): void {
		this.#closing.abort();
		this.#flow?.over.abort();
	}
	async close(): Promise<void> {
		this.beginClose();
		await Promise.allSettled([...this.#tasks]);
		this.#flow = undefined;
	}
	toJSON(): string {
		return "[REDACTED]";
	}

	#write<T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T {
		return this.#database.write((scope) => {
			const result = work(scope, this.#database.sql(scope));
			this.#last.get(scope)?.();
			return result;
		});
	}
	#run<T>(work: () => T): T {
		try {
			if (this.#closing.signal.aborted) return refuseFlow("UNAVAILABLE");
			const flow = this.#flow;
			if (flow !== undefined && isLive(flow) && this.#remainingMs(flow) === 0)
				this.#end(flow, "expired");
			return work();
		} catch (error) {
			throw flowError(error);
		}
	}
	#track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.catch(() => undefined).finally(() => this.#tasks.delete(task));
	}
	#admit(sql: SqlReader, peer: NativeDevicePeer): DeviceGrant {
		return this.#options.authorizer.requirePeerKind(sql, peer, KIND);
	}
	/** The rights of the device that approves, and the time. */
	#checkApprover(sql: SqlReader, flow: Flow, peer: NativeDevicePeer): void {
		if (!sameDevice(flow.device, this.#admit(sql, peer)) || this.#remainingMs(flow) === 0)
			refuseFlow("STALE");
	}
	/** The asking device's newest flow: the one in memory, or what a restart left of it. */
	#newest(peer: NativeDevicePeer): Flow | FlowRow | undefined {
		const flow = this.#flow;
		return this.#options.store.read((sql) => {
			const grant = this.#admit(sql, peer);
			return flow !== undefined && sameDevice(flow.device, grant)
				? flow
				: latestFlow(sql, grant.userId, grant.deviceId);
		});
	}
	#own(peer: NativeDevicePeer, flowId: string): Flow {
		const flow = this.#newest(peer);
		return flow !== undefined && "row" in flow && flow.row.id === flowId
			? flow
			: refuseFlow("NOT_FOUND");
	}
	#remainingMs({ row, startedMono }: Flow): number {
		const passed = this.#clock.monotonicMs() - startedMono;
		const left = Math.min(GMAIL_FLOW_TTL_MS - passed, row.expiresAt - this.#clock.wallMs());
		return Math.max(0, Math.floor(left));
	}
	#status(flow: Flow | FlowRow): GmailFlowStatus {
		if (!("row" in flow))
			return status(flow, {
				phase: flow.phase === "connected" ? "connected" : "failed",
				clientId: null,
				address: null,
				remainingMs: 0,
				reason: flow.reason,
				cleanup: flow.cleanup,
			});
		return status(flow.row, {
			phase: flow.phase,
			clientId: flow.client?.clientId ?? null,
			address: flow.address ?? null,
			remainingMs: isLive(flow) ? this.#remainingMs(flow) : 0,
			reason: flow.reason,
			cleanup: flow.cleanup,
		});
	}
	#audit(
		sql: SqlTransaction,
		row: Pick<FlowRow, "id" | "accountId">,
		action: string,
		actor: Actor,
	): void {
		this.#options.audit.append(sql, {
			id: newId(),
			at: this.#clock.wallMs(),
			action: `gmail.connect.${action.replaceAll("-", "_")}`,
			actor,
			refs: { account: row.accountId, flow: row.id },
		});
	}

	/** Tells the app to ask again. The flow's account may not exist yet, so only the ids name it. */
	#changed(scope: WorkScope, row: Pick<FlowRow, "userId" | "accountId">): void {
		this.#events.append(scope, {
			userId: row.userId,
			accountId: null,
			dataClass: "gmail.metadata",
			kind: "accounts.changed",
			ids: [row.accountId],
		});
	}

	#authorization(flow: Flow): GmailFlowAuthorization {
		const { row, client, redirectUri, proof } = flow;
		if (
			(flow.phase !== "ready" && flow.phase !== "awaiting-google") ||
			client === undefined ||
			redirectUri === undefined ||
			proof === undefined
		)
			return refuseFlow("STALE");
		flow.url ??= authorizationUrl({
			clientId: client.clientId,
			redirectUri,
			mode: row.mode,
			proof,
		});
		flow.phase = "awaiting-google";
		return Object.freeze({
			id: row.id,
			authorizationUrl: flow.url,
			expiresAt: row.expiresAt,
			remainingMs: this.#remainingMs(flow),
		});
	}
	#isState(flow: Flow, state: string): boolean {
		return flow.proof !== undefined && sameText(state, flow.proof.state);
	}
	/** A browser's request to the flow's loopback callback; it never throws. */
	#receive(flow: Flow, query: string): boolean {
		try {
			return this.#run(() => {
				if (flow.phase !== "awaiting-google") return false;
				const callback = readCallback(query);
				if (callback === undefined || !this.#isState(flow, callback.state))
					this.#end(flow, "callback-refused");
				else if (callback.code === null)
					this.#end(flow, callback.denied ? "denied" : "authorization-refused");
				else this.#present(flow, callback.code);
				return isLive(flow);
			});
		} catch {
			return false;
		}
	}

	/** Why the flow can't become a connection any more, by the rights and records of now. */
	#blocked(scope: WorkScope, sql: SqlTransaction, flow: Flow): GmailFlowReason | undefined {
		try {
			const { authorizer } = this.#options;
			if (!sameDevice(flow.device, authorizer.requireKind(sql, flow.device.deviceId, KIND)))
				return "device-changed";
		} catch {
			return "device-changed";
		}
		const { installation } = flow;
		const current = this.#options.installations?.current(sql);
		if (
			current?.pluginInstanceId !== installation.pluginInstanceId ||
			current.generation !== installation.generation
		)
			return "installation-changed";
		return this.#accounts.blocked(scope, flow.row, installation, flow.address);
	}
	/** Moves the flow on in the database if nothing blocks it; else says why it must end. */
	#advance(
		flow: Flow,
		from: "open" | "exchanging",
		to: "exchanging" | "review",
	): GmailFlowReason | undefined {
		try {
			return this.#write((scope, sql) => {
				const reason = this.#blocked(scope, sql, flow);
				if (reason !== undefined) return reason;
				if (!moveFlow(sql, flow.row.id, from, to)) return "store-failed";
				this.#changed(scope, flow.row);
				return undefined;
			});
		} catch {
			return "store-failed";
		}
	}

	/** Sends the code to Google, once. The database says so first, in case the hub stops now. */
	#present(flow: Flow, code: string): void {
		const { client, redirectUri, proof } = flow;
		if (client === undefined || redirectUri === undefined || proof === undefined)
			refuseFlow("STALE");
		const reason = this.#advance(flow, "open", "exchanging");
		if (reason !== undefined) {
			this.#end(flow, reason);
			return;
		}
		flow.phase = "exchanging";
		flow.proof = undefined;
		flow.url = undefined;
		flow.permission = null;
		const { verifier } = proof;
		this.#work(flow, () => this.#exchange(flow, { client, code, verifier, redirectUri }));
	}
	/** Runs the flow's one background task, then settles a flow that ended meanwhile. */
	#work(flow: Flow, task: () => Promise<void>): void {
		flow.busy = true;
		const run = async (): Promise<void> => {
			try {
				await task();
			} catch {
				this.#end(flow, "exchange-failed");
			}
			if (flow.phase === "failed") await this.#settle(flow);
			flow.busy = false;
		};
		this.#track(run());
	}
	async #exchange(flow: Flow, input: CodeExchange): Promise<void> {
		const { google } = this.#options;
		const askedAt = this.#clock.wallMs();
		const answer = await google.exchange(input, this.#closing.signal);
		if (answer.kind !== "granted") {
			flow.permission = answer.kind === "unusable" ? answer.held : undefined;
			return this.#end(flow, "exchange-failed");
		}
		const { accessToken, refreshToken, expiresInMs, scope } = answer.grant;
		flow.permission = refreshToken;
		if (!scopesAllowed(flow.row.mode, scope)) return this.#end(flow, "scope-refused");
		if (!isLive(flow)) return;
		flow.address = await google.address(accessToken, this.#closing.signal);
		if (flow.address === undefined) return this.#end(flow, "profile-refused");
		if (!isLive(flow) || this.#closing.signal.aborted) return;
		const reason = this.#advance(flow, "exchanging", "review");
		if (reason !== undefined) return this.#end(flow, reason);
		flow.tokens = Object.freeze({
			kind: "gmail-oauth",
			accessToken,
			refreshToken,
			expiresAt: askedAt + expiresInMs,
		});
		flow.phase = "review";
	}

	/** Ends a flow without a connection. Whatever Google permitted is dealt with afterwards. */
	#end(flow: Flow, reason: GmailFlowReason): void {
		if (flow.committing) this.#confirm(flow);
		if (this.#closing.signal.aborted || !isLive(flow)) return;
		flow.phase = "failed";
		flow.reason = reason;
		flow.cleanup = flow.permission === undefined ? "none" : "pending";
		this.#forget(flow);
		this.#save(flow);
		if (flow.cleanup === "pending" && !flow.busy) this.#work(flow, async () => {});
	}
	#save(flow: Flow): void {
		try {
			this.#write((scope, sql) => this.#saveEnd(scope, sql, flow));
			flow.saved = true;
		} catch {
			flow.saved = false;
		}
	}
	#forget(flow: Flow): void {
		flow.over.abort();
		if (flow.client !== undefined) flow.client = { ...flow.client, clientSecret: null };
		flow.redirectUri = undefined;
		flow.proof = undefined;
		flow.url = undefined;
		flow.tokens = undefined;
	}
	#saveEnd(scope: WorkScope, sql: SqlTransaction, flow: Flow): void {
		const { row, reason, cleanup } = flow;
		if (reason === null) return;
		let changed = failFlow(sql, row.id, reason, cleanup);
		if (changed) {
			const actor = reason === "cancelled" ? ({ kind: "device", id: row.deviceId } as const) : HUB;
			this.#audit(sql, row, `ended.${reason}`, actor);
		} else if (cleanup !== "pending") changed = settleFlow(sql, row.id, cleanup);
		if (cleanup !== "pending" && cleanup !== "none")
			this.#audit(sql, row, `cleanup.${cleanup}`, HUB);
		if (changed) this.#changed(scope, row);
	}
	/** Revokes what a failed new connection was given, unless a connected mailbox can depend on it. */
	async #settle(flow: Flow): Promise<void> {
		const { permission, client, address, row } = flow;
		if (this.#closing.signal.aborted) return;
		flow.permission = undefined;
		if (permission === undefined || client === undefined) flow.cleanup = "none";
		else {
			let cleanup: GmailFlowCleanup = "unconfirmed";
			try {
				const sharing = this.#write((scope) =>
					this.#accounts.sharing(scope, row, client.clientId, address),
				);
				if (sharing !== undefined) cleanup = sharing;
				else if (
					permission !== null &&
					(await this.#options.google.revoke(permission, this.#closing.signal))
				)
					cleanup = "revoked";
			} catch {
				/* Not known to be gone. */
			}
			if (this.#closing.signal.aborted) return;
			flow.cleanup = cleanup;
		}
		this.#save(flow);
	}
	/** Learns from the database whether the transaction `complete` ran in was committed. */
	#confirm(flow: Flow): void {
		if (!flow.committing) return;
		flow.committing = false;
		let outcome: Pick<FlowRow, "phase" | "cleanup"> | undefined;
		try {
			outcome = this.#options.store.read((sql) => flowOutcome(sql, flow.row.id));
		} catch {
			/* Handled as unknown below. */
		}
		if (outcome?.phase === "review") return;
		// Never revoked from here on: these tokens are, or may be, the connection's.
		flow.permission = undefined;
		if (outcome?.phase === "connected") {
			flow.phase = "connected";
			flow.cleanup = outcome.cleanup;
		} else {
			flow.phase = "failed";
			flow.reason = "store-failed";
			flow.cleanup = "unconfirmed";
			flow.saved = false;
		}
		this.#forget(flow);
	}

	/** Ends the flow when its time is up, or within seconds of losing the rights it needs. */
	async #watch(flow: Flow): Promise<void> {
		while (isLive(flow)) {
			try {
				await this.#clock.after(Math.min(MAX_WAIT_MS, this.#remainingMs(flow)), flow.over.signal);
			} catch {
				return this.#end(flow, "expired");
			}
			if (this.#remainingMs(flow) === 0) return this.#end(flow, "expired");
			let reason: GmailFlowReason | undefined;
			try {
				reason = this.#write((scope, sql) => this.#blocked(scope, sql, flow));
			} catch {
				reason = "store-failed";
			}
			if (reason !== undefined) return this.#end(flow, reason);
		}
	}
}
