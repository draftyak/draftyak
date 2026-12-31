import type { Account } from "@draftyak/protocol/entities/account";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPABILITY_BITS } from "../../../src/authz/decide.ts";
import {
	GMAIL_CONNECTION_MIGRATIONS,
	GmailAccountClients,
} from "../../../src/channels/gmail/connection/account-clients.ts";
import {
	GMAIL_CREDENTIAL_MIGRATIONS,
	GMAIL_DELETION_DELAY_MS,
	type OutboxLoan,
} from "../../../src/channels/gmail/connection/google-credentials.ts";
import { GoogleSignInRequests } from "../../../src/channels/gmail/connection/google-requests.ts";
import { createNativeGmailSignInHandle } from "../../../src/channels/gmail/connection/native-sign-in.ts";
import { GmailSignIn } from "../../../src/channels/gmail/connection/sign-in.ts";
import { GmailPolling, GmailSyncWorkers } from "../../../src/channels/gmail/job.ts";
import { GmailUnitBudget } from "../../../src/channels/gmail/quota.ts";
import { createGmailReader } from "../../../src/channels/gmail/readback-http.ts";
import { type CredentialRefresh, CredentialVault } from "../../../src/credentials/vault.ts";
import { EventLog } from "../../../src/events/log.ts";
import { withOwnOutbox } from "../../../src/outbox/own-outbox.ts";
import { idOf, owner } from "../../authz/native-fixture.ts";
import { FakeChannel, MINUTE, SECOND, SendHub } from "../../lifecycle/send-path-fixture.ts";
import {
	type ApprovedItem,
	approvalRows,
	heads,
	itemRow,
	manySends,
} from "../../outbox/claim-fixture.ts";
import type { NativeApplyFixture } from "../../sync/apply-fixture.ts";
import { type Mailbox, mailbox, page, refusal, reply } from "../sync-fixture.ts";
import {
	createGoogleFixture,
	type GoogleFixture,
	type GoogleStep,
	PUBLIC_POLICY,
	SOCKET_WAIT,
} from "./google-fixture.ts";
import { type SignInFixture, settle, signInFixture } from "./sign-in-fixture.ts";

const HUB = { kind: "hub", id: null } as const;
const CLIENT = { clientId: "DYTEST-public-client", clientSecret: null };
const answer = (status: number, body: string): GoogleStep => ({ kind: "reply", status, body });
const mailboxOf = (accountId: string) =>
	({ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" }) as const;
const tokens = (accessToken: string, expiresAt: number) =>
	({ kind: "gmail-oauth", accessToken, refreshToken: "DYTEST-refresh", expiresAt }) as const;
const LATER = Date.UTC(2100, 0, 1);
const HOUR = 60 * MINUTE;

// Google doesn't know the refresh tokens of these mailboxes, so it answers `invalid_grant`.
let google: GoogleFixture;
beforeEach(async () => {
	google = await createGoogleFixture();
});
afterEach(async () => {
	await google.close();
});

describe("a mailbox whose sign-in Google has ended", () => {
	let hub: SendHub;
	let vault: CredentialVault;
	let clients: GmailAccountClients;
	beforeEach(async () => {
		hub = await SendHub.open({
			gmailcredentials: GMAIL_CREDENTIAL_MIGRATIONS,
			gmailconnections: GMAIL_CONNECTION_MIGRATIONS,
		});
		const { store, audit, key } = hub.f.native;
		vault = new CredentialVault(store, audit, key, hub.clock);
		clients = clientsWith();
	});
	afterEach(async () => {
		vault.destroy();
		await hub.close();
	});

	const lend: OutboxLoan = (work) => {
		const { store, audit, identity, key, registry } = hub.f.native;
		return withOwnOutbox(
			{ store, audit, identity, devices: registry, masterKey: key, clock: hub.clock },
			work,
		);
	};
	const noOutbox: OutboxLoan = () => {
		throw new Error("DYTEST outbox");
	};
	function clientsWith(
		changes: { withOutbox?: OutboxLoan; timeoutMs?: number } = {},
	): GmailAccountClients {
		const { accountDatabase: database, native } = hub.f;
		const now = () => hub.clock.wall;
		return new GmailAccountClients({
			store: native.store,
			vault,
			database,
			events: new EventLog(database, now),
			audit: native.audit,
			withOutbox: lend,
			egressPolicy: PUBLIC_POLICY,
			now,
			...changes,
		});
	}
	const rows = <T>(sql: string, values: readonly (string | number)[] = []): T[] =>
		hub.f.native.store.read((db) => db.all<T>(sql, values));
	/** Gives the account a Google client and tokens. By default its access token has ended. */
	function connect(accountId: string, expiresAt = 0): string {
		const { accountDatabase: database, native } = hub.f;
		const [old] = rows<{ id: string }>("SELECT id FROM main.credentials WHERE owner_id=?", [
			accountId,
		]);
		database.write((scope) => {
			if (old) vault.purgeInTransaction(database.sql(scope), old.id, mailboxOf(accountId), HUB);
			clients.credentials.createInTransaction(
				scope,
				accountId,
				owner(native),
				tokens("DYTEST-first", expiresAt),
			);
			clients.bindInTransaction(scope, accountId, CLIENT, HUB);
		});
		return accountId;
	}
	/** An approved message of a connected mailbox of its own. */
	async function approved(kind: "now" | "at" = "now", expiresAt?: number) {
		const item = await hub.approve(kind, { channel: "email" });
		return { item, accountId: connect(item.binding.accountId, expiresAt) };
	}
	const referenceOf = (accountId: string): string =>
		rows<{ ref: string }>(
			"SELECT credential_ref AS ref FROM main.gmail_credentials WHERE account_id=?",
			[accountId],
		)[0]?.ref ?? "";
	function use(
		accountId: string,
		refresh: CredentialRefresh = clients.refresh,
		requestClass: "read" | "send" = "read",
	): Promise<string> {
		return google.run(() =>
			vault.withCredential(
				referenceOf(accountId),
				mailboxOf(accountId),
				{ requestClass, refresh },
				(value) => (value.kind === "gmail-oauth" ? value.accessToken : ""),
			),
		);
	}
	const refused = (accountId: string, refresh?: CredentialRefresh): Promise<void> =>
		expect(use(accountId, refresh)).rejects.toThrow("Credential unavailable");
	const account = (accountId: string): Account | undefined => hub.f.readAccount(accountId)?.account;
	const statusOf = (accountId: string) =>
		rows<{ status: string }>("SELECT status FROM main.credentials WHERE id=?", [
			referenceOf(accountId),
		])[0]?.status;
	/** What the log and the app were told since then. */
	const told = (from: ReturnType<typeof heads>) => ({
		audit: rows<{ action: string; refs: string }>(
			"SELECT action,refs FROM main.audit_events WHERE seq>? ORDER BY seq",
			[from.audit],
		),
		events: rows<{ account_id: string; kind: string; ids: string }>(
			"SELECT account_id,kind,ids FROM main.events WHERE seq>? ORDER BY seq",
			[from.events],
		),
	});
	const LOST = { state: "NEEDS_REAPPROVAL", reason: "credential_lost" };
	const statesOf = (ids: readonly string[]) =>
		[...new Set(ids.map((id) => JSON.stringify(hub.state({ id }))))].map((state) =>
			JSON.parse(state),
		);
	const signInAgain = (accountId: string, expiresAt = hub.clock.wall + HOUR) =>
		hub.f.accountDatabase.write((scope) =>
			clients.credentials.replaceInTransaction(scope, accountId, tokens("DYTEST-next", expiresAt)),
		);
	/** A renewal that waits for Google's answer, and what ends that wait. */
	async function asking(accountId: string) {
		const gate = Promise.withResolvers<void>();
		google.next("/token", { kind: "gate", open: gate.promise });
		const ended = refused(accountId);
		await vi.waitFor(() => expect(google.requests).toHaveLength(1), SOCKET_WAIT);
		return async (): Promise<void> => {
			gate.resolve();
			await ended;
		};
	}

	it.each(["now", "at"] as const)(
		"says until when it can be signed in again, and its approved %s message needs a new approval",
		async (kind) => {
			const { item, accountId } = await approved(kind);
			const chat = await hub.approve("now");
			const other = await approved("now", LATER);
			const before = hub.f.readAccount(accountId);
			const untouched = () =>
				[chat, other.item].map((beside) => [
					hub.f.readAccount(beside.binding.accountId),
					itemRow(hub.f, beside.id),
					approvalRows(hub.f, beside.id),
				]);
			const beside = untouched();
			const from = heads(hub.f);
			await refused(accountId);
			const deleteAt = hub.clock.wall + GMAIL_DELETION_DELAY_MS;
			// The generation stays, and with it the stored mail.
			expect(hub.f.readAccount(accountId)).toEqual({
				account: { ...before?.account, status: "credential_lost", deletionDeadline: deleteAt },
				generation: before?.generation,
			});
			expect(clients.credentials.deadline(accountId)).toEqual({
				invalidAt: hub.clock.wall,
				deleteAt,
			});
			expect(statusOf(accountId)).toBe("revoked");
			expect(hub.state(item)).toEqual(LOST);
			expect(approvalRows(hub.f, item.id)).toMatchObject([
				{ consumed_at: null, voided_at: hub.clock.wall, void_reason: "credential_lost" },
			]);
			expect(untouched()).toEqual(beside);
			const { audit, events } = told(from);
			const noted = ["account.changed", "outbox.voided", "credential.revoked"];
			expect(audit.map(({ action }) => action).filter((action) => noted.includes(action))).toEqual(
				noted,
			);
			for (const { refs } of audit)
				for (const ref of Object.values(JSON.parse(refs) as object))
					expect(ref).toMatch(/^[0-9A-Z]{26}$/);
			expect(events).toEqual([
				{ account_id: accountId, kind: "accounts.changed", ids: JSON.stringify([accountId]) },
				{ account_id: accountId, kind: "outbox.changed", ids: JSON.stringify([item.id]) },
			]);
			// Nobody asks Google again.
			hub.clock.advance(2 * MINUTE);
			await refused(accountId);
			expect(google.requests).toHaveLength(1);
		},
	);

	it("is noticed once when twenty callers ask at the same time", async () => {
		const { accountId } = await approved();
		const from = heads(hub.f);
		await Promise.all(Array.from({ length: 20 }, () => refused(accountId)));
		expect(google.requests).toHaveLength(1);
		const { audit, events } = told(from);
		expect(audit.filter(({ action }) => action === "account.changed")).toHaveLength(1);
		expect(audit.filter(({ action }) => action === "credential.revoked")).toHaveLength(1);
		expect(events.filter(({ kind }) => kind === "accounts.changed")).toHaveLength(1);
	});

	it.each<[string, GoogleStep]>([
		["loses the connection", { kind: "lost" }],
		["doesn't answer in time", { kind: "hang" }],
		["has trouble of its own", answer(500, '{"error":"server_error"}')],
		["has trouble and names the grant", answer(503, '{"error":"invalid_grant"}')],
		["refuses the client", answer(400, '{"error":"invalid_client"}')],
		["refuses what the client asks for", answer(400, '{"error":"unauthorized_client"}')],
		["refuses the client by its status", answer(401, '{"error":"invalid_grant"}')],
		["says both yes and no", answer(200, '{"error":"invalid_grant"}')],
		["can't be read", answer(400, '{"error":"invalid_grant"')],
		["refuses and gives a token", answer(400, '{"error":"invalid_grant","access_token":"DYTEST"}')],
	])("isn't assumed when Google %s", async (_name, step) => {
		const { item, accountId } = await approved();
		const before = hub.f.readAccount(accountId);
		const from = heads(hub.f);
		google.next("/token", step);
		const timeoutMs = step.kind === "hang" ? 1_500 : 5_000;
		await refused(accountId, clientsWith({ timeoutMs }).refresh);
		expect(google.requests).toHaveLength(1);
		expect(hub.f.readAccount(accountId)).toEqual(before);
		expect(clients.credentials.deadline(accountId)).toBeNull();
		expect(hub.state(item)).toEqual({ state: "APPROVED", reason: null });
		expect(told(from)).toEqual({ audit: [], events: [] });
	});

	it("isn't assumed for a send, which never asks Google", async () => {
		const { item, accountId } = await approved();
		await expect(use(accountId, clients.refresh, "send")).rejects.toThrow("Credential unavailable");
		expect(google.requests).toEqual([]);
		expect(account(accountId)?.status).toBe("active");
		expect(hub.state(item).state).toBe("APPROVED");
	});

	it("isn't marked when it was signed in again before Google's answer", async () => {
		const { item, accountId } = await approved();
		const answered = await asking(accountId);
		signInAgain(accountId);
		await answered();
		expect(account(accountId)).toMatchObject({ status: "active", deletionDeadline: null });
		expect(clients.credentials.deadline(accountId)).toBeNull();
		expect(hub.state(item).state).toBe("APPROVED");
		expect(await use(accountId)).toBe("DYTEST-next");
	});

	it("isn't marked when Google's answer is about a credential that is no longer stored", async () => {
		const { item, accountId } = await approved();
		const answered = await asking(accountId);
		const reference = referenceOf(accountId);
		hub.f.native.store.write((tx) =>
			tx.run("UPDATE main.credentials SET generation=generation+1 WHERE id=?", [reference]),
		);
		await answered();
		expect(account(accountId)).toMatchObject({ status: "active", deletionDeadline: null });
		expect(clients.credentials.deadline(accountId)).toBeNull();
		expect(statusOf(accountId)).toBe("active");
		expect(hub.state(item).state).toBe("APPROVED");
	});

	it("keeps the state of a disconnect that began before Google's answer", async () => {
		const { item, accountId } = await approved();
		const answered = await asking(accountId);
		hub.f.replaceAccount(accountId, (value) => ({ ...value, status: "disconnecting" }));
		const from = heads(hub.f);
		await answered();
		expect(account(accountId)).toMatchObject({ status: "disconnecting", deletionDeadline: null });
		expect(statusOf(accountId)).toBe("revoked");
		expect(hub.state(item).state).toBe("APPROVED");
		const { audit, events } = told(from);
		expect(audit.map(({ action }) => action)).toEqual(["credential.revoked"]);
		expect(events.map(({ kind }) => kind)).toEqual(["accounts.changed"]);
	});

	it("is marked with what changed while Google was asked", async () => {
		const { item, accountId } = await approved();
		const answered = await asking(accountId);
		hub.f.replaceAccount(accountId, (value) => ({ ...value, alias: "home", status: "paused" }));
		await answered();
		expect(hub.f.readAccount(accountId)).toMatchObject({
			account: { alias: "home", status: "credential_lost" },
			generation: 2,
		});
		expect(hub.state(item)).toEqual(LOST);
	});

	it("ends more messages than fit in one page", async () => {
		const { accountId, ids } = manySends(hub.f, 40);
		connect(accountId);
		await refused(accountId);
		expect(statesOf(ids)).toEqual([LOST]);
	});

	it("is marked although one of its messages is damaged, and the others end", async () => {
		// More than the hub reads at once.
		const { accountId, ids } = manySends(hub.f, 102);
		connect(accountId);
		const [first = "", damaged = "", ...others] = [...ids].sort();
		hub.alter(`UPDATE outbox SET mac='${"0".repeat(64)}' WHERE id='${damaged}'`);
		const from = heads(hub.f);
		await refused(accountId);
		expect(account(accountId)?.status).toBe("credential_lost");
		expect(statusOf(accountId)).toBe("revoked");
		expect(hub.state({ id: damaged })).toEqual({ state: "PENDING_APPROVAL", reason: null });
		expect(statesOf([first, ...others])).toEqual([LOST]);
		expect(told(from).events.filter(({ kind }) => kind === "accounts.changed")).toHaveLength(1);
	});

	it("is marked while a message is being sent, which the send itself ends", async () => {
		const { item, accountId } = await approved("now", LATER);
		await hub.leave(item, "SENDING");
		signInAgain(accountId, 0);
		await refused(accountId);
		expect(account(accountId)?.status).toBe("credential_lost");
		expect(hub.state(item)).toEqual({ state: "SENDING", reason: null });
		expect(hub.attempts()).toEqual([{ outboxId: item.id, state: "SENDING" }]);
	});

	it("changes nothing when that can't be stored, and hears it again at the next renewal", async () => {
		const { item, accountId } = await approved();
		const before = hub.f.readAccount(accountId);
		const answered = await asking(accountId);
		hub.alter(
			"CREATE TRIGGER dytest_fault BEFORE UPDATE OF account_json ON accounts BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END",
		);
		await answered();
		hub.alter("DROP TRIGGER dytest_fault");
		expect(hub.f.readAccount(accountId)).toEqual(before);
		expect(clients.credentials.deadline(accountId)).toBeNull();
		expect(statusOf(accountId)).toBe("active");
		expect(hub.state(item).state).toBe("APPROVED");
		hub.clock.advance(5 * SECOND);
		await refused(accountId);
		expect(google.requests).toHaveLength(2);
		expect(account(accountId)?.status).toBe("credential_lost");
		expect(hub.state(item)).toEqual(LOST);
	});

	it.each<["before" | "after", boolean]>([
		["before", false],
		["after", true],
	])("is as Google said when the hub stops right %s that is stored", async (moment, marked) => {
		const { item, accountId } = await approved();
		const stopped = Promise.withResolvers<void>();
		void use(accountId, async (value, context) => {
			if (moment === "after") await clients.refresh(value, context).catch(() => undefined);
			stopped.resolve();
			return new Promise(() => {});
		}).catch(() => undefined);
		await stopped.promise;
		const session = await hub.reopen();
		const handle = createNativeGmailSignInHandle(
			session,
			hub.f.native.key,
			hub.clock,
			PUBLIC_POLICY,
		);
		const { credentials } = handle.get().clients;
		expect(credentials.deadline(accountId) !== null).toBe(marked);
		expect(account(accountId)?.status).toBe(marked ? "credential_lost" : "active");
		expect(statusOf(accountId)).toBe(marked ? "revoked" : "active");
		expect(hub.state(item)).toEqual(marked ? LOST : { state: "APPROVED", reason: null });
		await handle.close();
	});

	it("ends in the next process what couldn't end in this one", async () => {
		const { item, accountId } = await approved("at");
		await refused(accountId, clientsWith({ withOutbox: noOutbox }).refresh);
		expect(hub.state(item).state).toBe("SCHEDULED");
		const session = await hub.reopen();
		const handle = createNativeGmailSignInHandle(
			session,
			hub.f.native.key,
			hub.clock,
			PUBLIC_POLICY,
		);
		handle.get().clients.credentials.endLeftSends();
		expect(hub.state(item)).toEqual(LOST);
		await handle.close();
	});

	/** The sign-in service of the process that opened this session, with a Gmail plugin to connect. */
	function signInOf(
		{ store, audit }: Pick<Awaited<ReturnType<SendHub["reopen"]>>, "store" | "audit">,
		accountId: string,
		withOutbox: OutboxLoan,
	) {
		const { authorizer, key } = hub.f.native;
		const pluginInstanceId = account(accountId)?.pluginInstanceId ?? "";
		const held = new CredentialVault(store, audit, key, hub.clock);
		const service = new GmailSignIn({
			store,
			vault: held,
			audit,
			authorizer,
			google: new GoogleSignInRequests(PUBLIC_POLICY, hub.clock),
			egressPolicy: PUBLIC_POLICY,
			withOutbox,
			installations: { current: () => ({ pluginInstanceId, generation: 1 }) },
			approvals: {
				consume: () => {
					throw new Error("DYTEST approval");
				},
			},
			clock: hub.clock,
		});
		return {
			start: () =>
				service.start(hub.f.device.peer, { mode: "full", disclosureVersion: 1, accountId }),
			close: async () => {
				await service.close();
				held.destroy();
			},
		};
	}

	it("isn't signed in again before the messages have ended that couldn't end at first", async () => {
		const { item, accountId } = await approved("at");
		const other = await approved("at", LATER);
		await refused(accountId, clientsWith({ withOutbox: noOutbox }).refresh);
		expect(account(accountId)?.status).toBe("credential_lost");
		expect(hub.state(item).state).toBe("SCHEDULED");
		const { native } = hub.f;
		const stuck = signInOf(native, accountId, noOutbox);
		expect(() => stuck.start()).toThrow("UNAVAILABLE");
		await stuck.close();
		const service = signInOf(native, accountId, lend);
		expect(service.start()).toMatchObject({ accountId, reconnect: true });
		expect(hub.state(item)).toEqual(LOST);
		expect(hub.state(other.item).state).toBe("SCHEDULED");
		await service.close();
	});

	it("ends no message for a device that may not connect accounts", async () => {
		const { item, accountId } = await approved("at");
		await refused(accountId, clientsWith({ withOutbox: noOutbox }).refresh);
		const { native, device } = hub.f;
		native.store.write((tx) =>
			tx.run("UPDATE main.devices SET capabilities=capabilities & ~? WHERE id=?", [
				CAPABILITY_BITS.admin,
				idOf(device),
			]),
		);
		const service = signInOf(native, accountId, lend);
		expect(() => service.start()).toThrow("FORBIDDEN");
		expect(hub.state(item).state).toBe("SCHEDULED");
		await service.close();
	});

	it("can be signed in again although a damaged message can't end", async () => {
		const { accountId, ids } = manySends(hub.f, 2);
		connect(accountId);
		const [damaged = ""] = ids;
		hub.alter(`UPDATE outbox SET mac='${"0".repeat(64)}' WHERE id='${damaged}'`);
		await refused(accountId);
		const service = signInOf(hub.f.native, accountId, lend);
		expect(service.start()).toMatchObject({ accountId, reconnect: true });
		await service.close();
	});

	it("is told apart from a fault by a check before a send", async () => {
		const { store } = hub.f.native;
		const reader = createGmailReader({
			store,
			vault,
			refresh: clients.refresh,
			networkPolicy: PUBLIC_POLICY,
			units: new GmailUnitBudget(hub.clock),
			clock: hub.clock,
		});
		const { item, accountId } = await approved();
		const check = () =>
			google.run(() =>
				reader.read(accountId, { kind: "profile" }, new AbortController().signal, {
					lane: "claim",
				}),
			);
		google.next("/token", answer(503, "<html>"));
		expect(await check()).toEqual({ ok: false, failure: "unavailable" });
		// Until the pause is over, Google isn't asked again.
		expect(await check()).toEqual({ ok: false, failure: "unavailable" });
		expect(google.requests).toHaveLength(1);
		hub.clock.advance(5 * SECOND);
		expect(await check()).toEqual({ ok: false, failure: "auth" });
		expect(account(accountId)?.status).toBe("credential_lost");
		expect(hub.state(item)).toEqual(LOST);
		await reader.drain();
	});

	const until = (moment: number): number => moment - hub.clock.wall;
	/** The running send path with a Gmail channel that renews its sign-in as this mailbox does. */
	async function sending() {
		const sent: FakeChannel[] = [];
		const run = await hub.start({
			email(parts) {
				const channel = new FakeChannel(parts);
				sent.push(channel);
				return {
					sender: channel,
					hooks: channel.hooks,
					refresh: (value, context) => google.run(() => clients.refresh(value, context)),
				};
			},
		});
		return { run, requests: () => sent.flatMap(({ requests }) => requests) };
	}
	async function pass(item: ApprovedItem): Promise<void> {
		await hub.pass(until(item.notBefore) + SECOND);
	}

	it("sends nothing when the renewal before a send shows it", async () => {
		const { item, accountId } = await approved();
		const chat = await hub.approve("now");
		const { run, requests } = await sending();
		await pass(item);
		await vi.waitFor(() => expect(hub.state(item)).toEqual(LOST), SOCKET_WAIT);
		await hub.pass(2 * MINUTE);
		expect(account(accountId)?.status).toBe("credential_lost");
		expect(requests()).toEqual([]);
		expect(hub.attempts().map(({ outboxId }) => outboxId)).toEqual([chat.id]);
		expect(run.chat?.requests).toEqual([chat.id]);
		expect(google.requests).toHaveLength(1);
		expect(run.errors).toEqual([]);
	});

	it.each([
		["", false],
		[", also once it is signed in again", true],
	])("sends nothing at the time of a scheduled message%s", async (_name, signedIn) => {
		const { item, accountId } = await approved("at");
		const { run, requests } = await sending();
		await refused(accountId);
		if (signedIn) {
			signInAgain(accountId);
			hub.f.replaceAccount(accountId, (value) => ({
				...value,
				status: "active",
				deletionDeadline: null,
			}));
		}
		await pass(item);
		await hub.pass(2 * MINUTE);
		expect(hub.state(item)).toEqual(LOST);
		expect(requests()).toEqual([]);
		expect(hub.attempts()).toEqual([]);
		expect(run.errors).toEqual([]);
	});
});

describe("a sync of a mailbox", () => {
	const opened: NativeApplyFixture[] = [];
	const ends: (() => Promise<void> | void)[] = [];
	afterEach(async () => {
		for (const end of ends.splice(0)) await end();
		for (const f of opened.splice(0)) await f.cleanup();
	});
	async function connected() {
		const box = await mailbox(opened);
		const { account, accounts, database, events, native, store } = box.f;
		const { audit, identity, key, registry } = native;
		const vault = new CredentialVault(store, audit, key, box.clock);
		ends.push(() => vault.destroy());
		const clients = new GmailAccountClients({
			store,
			vault,
			database,
			events,
			audit,
			withOutbox: (work) =>
				withOwnOutbox(
					{ store, audit, identity, devices: registry, masterKey: key, clock: box.clock },
					work,
				),
			egressPolicy: PUBLIC_POLICY,
			now: () => box.clock.wall,
		});
		const reference = database.write((scope) => {
			clients.bindInTransaction(scope, account.id, CLIENT, HUB);
			return clients.credentials.createInTransaction(
				scope,
				account.id,
				account.userId,
				tokens("DYTEST-first", 0),
			);
		});
		/** A page of the plugin, whose request needs the mailbox's token. */
		const read = async ({ signal }: { signal: AbortSignal }) => {
			try {
				await google.run(() =>
					vault.withCredential(
						reference,
						mailboxOf(account.id),
						{ requestClass: "read", refresh: clients.refresh, signal },
						() => undefined,
					),
				);
				return reply(page("gh1.p.100"));
			} catch {
				return refusal("AUTH_REVOKED");
			}
		};
		const record = () => database.write((scope) => accounts.get(scope, account.userId, account.id));
		return { box, clients, read, record };
	}
	const polling = (box: Mailbox): GmailSyncWorkers => {
		const workers = new GmailSyncWorkers({
			services: box.services,
			devices: box.f.devices,
			served: () => true,
			gate: { state: () => "running" },
			tasks: [new GmailPolling(box.services)],
		});
		ends.push(() => workers.stop());
		workers.start();
		return workers;
	};

	it("marks it when the sign-in has ended, and no worker goes on", async () => {
		const { box, clients, read, record } = await connected();
		box.answers.push(read);
		const workers = polling(box);
		await vi.waitFor(async () => {
			box.clock.advance(0);
			expect(record()?.account.status).toBe("credential_lost");
		}, SOCKET_WAIT);
		expect(record()).toMatchObject({
			account: { deletionDeadline: clients.credentials.deadline(box.f.account.id)?.deleteAt },
			generation: box.f.generation,
		});
		for (let turn = 0; turn < 40; turn++) {
			await settle();
			box.clock.advance(5_000);
		}
		await settle();
		expect(workers.running()).toEqual([]);
		expect(box.calls).toHaveLength(1);
	});

	it("doesn't mark it because the plugin says so", async () => {
		const { box, clients, record } = await connected();
		box.answers.push(refusal("AUTH_REVOKED"));
		polling(box);
		for (let turn = 0; turn < 20; turn++) {
			await settle();
			box.clock.advance(5_000);
		}
		expect(box.calls).toHaveLength(1);
		expect(box.state().stopCode).toBe("AUTH_REVOKED");
		expect(record()).toMatchObject({
			account: { status: "active", deletionDeadline: null },
			generation: box.f.generation,
		});
		expect(clients.credentials.deadline(box.f.account.id)).toBeNull();
	});
});

describe("signing in again after Google has ended the sign-in", () => {
	let s: SignInFixture;
	let accountId: string;
	beforeEach(async () => {
		s = await signInFixture();
		({ id: accountId } = await s.connected());
		s.clock.advance(HOUR);
		await settle();
		await refused();
	});
	afterEach(async () => {
		await s.close();
	});
	const refused = () =>
		expect(google.run(() => s.tokens(accountId, s.signIn.clients.refresh))).rejects.toThrow(
			"Credential unavailable",
		);
	const again = () => ({ mode: "full", disclosureVersion: 3, accountId });
	const deadline = () => s.signIn.clients.credentials.deadline(accountId);

	it.each([
		["before", GMAIL_DELETION_DELAY_MS - 1_000],
		["after", GMAIL_DELETION_DELAY_MS + 1_000],
	])("makes the mailbox work again %s its last day", async (_name, passed) => {
		expect(s.account(accountId)).toMatchObject({
			status: "credential_lost",
			deletionDeadline: deadline()?.deleteAt,
		});
		s.clock.advance(passed);
		await settle();
		expect(await s.connected(again())).toMatchObject({
			id: accountId,
			status: "active",
			deletionDeadline: null,
		});
		expect(deadline()).toBeNull();
		expect(await s.tokens(accountId)).toMatchObject({ kind: "gmail-oauth" });
	});

	it("makes the mailbox work again when Google's refusal comes in the middle of it", async () => {
		await s.connected(again());
		s.clock.advance(HOUR - 5 * MINUTE);
		expect((await s.signInAs(again())).phase).toBe("review");
		s.clock.advance(5 * MINUTE);
		await settle();
		await refused();
		expect(s.account(accountId)?.status).toBe("credential_lost");
		s.complete(s.approval(s.review()));
		await settle();
		expect(s.account(accountId)).toMatchObject({ status: "active", deletionDeadline: null });
		expect(deadline()).toBeNull();
		expect(await s.tokens(accountId)).toMatchObject({ kind: "gmail-oauth" });
	});

	it("leaves everything as it is when it fails", async () => {
		const [marked, until] = [s.account(accountId), deadline()];
		expect(until).not.toBeNull();
		const unchanged = () => {
			expect(s.account(accountId)).toEqual(marked);
			expect(deadline()).toEqual(until);
		};
		s.google.address.mockResolvedValueOnce("other@draftyak.example");
		expect(await s.signInAs(again())).toMatchObject({ phase: "failed", reason: "wrong-mailbox" });
		unchanged();
		expect((await s.signInAs(again())).phase).toBe("review");
		unchanged();
		const context = s.approval(s.review(), {}, { digest: "0".repeat(64) });
		expect(() => s.complete(context)).toThrow("STALE");
		await settle();
		unchanged();
		await expect(s.tokens(accountId, s.signIn.clients.refresh)).rejects.toThrow(
			"Credential unavailable",
		);
	});
});
