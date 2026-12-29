import { setTimeout as delay } from "node:timers/promises";
import { createSlackSocketFake, type SlackSocketFake } from "@draftyak/fakes/slack";
import { AccountStatus } from "@draftyak/protocol/entities/common";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	createSlackDisconnect,
	type SlackDisconnectParts,
	type SlackDisconnectReport,
	type SlackDisconnectRequest,
} from "../../src/channels/slack/disconnect.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { EventLog } from "../../src/events/log.ts";
import { type JobKind, JobQueue } from "../../src/jobs/queue.ts";
import { systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { createHubLifecycle, type HubLifecycle } from "../../src/lifecycle/state.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import { openEncrypted } from "../../src/store/open.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { credentialMigrations } from "../credentials/helpers.ts";
import {
	type SlackWireRequest,
	type SlackWireServer,
	slackWireServer,
} from "../helpers/native-slack-connect.ts";
import { type Fixture, fixture, native } from "../outbox/propose-fixture.ts";
import { nativeBinding } from "../store/helpers.ts";

type Token = "user" | "app";
interface Case {
	readonly accountId: string;
	readonly userId: string;
	readonly fake: SlackSocketFake;
	/** Every outside effect of the disconnect, in order, with the hub state it saw. */
	readonly log: string[];
	readonly answers: Partial<Record<Token | "other", (request: SlackWireRequest) => Promise<void>>>;
	parts: SlackDisconnectParts;
	run(change?: Partial<SlackDisconnectRequest>): Promise<SlackDisconnectReport>;
}

let base: Fixture;
let server: SlackWireServer;
let current: Case | undefined;
const fakes: SlackSocketFake[] = [];

// The fake doesn't know this second user token: it ends the call unless the test has an answer.
const otherToken = {
	kind: "slack-token",
	accessToken: "DYTEST-SLACK-USER-other",
	expiresAt: null,
} as const;
const userBinding = (accountId: string) =>
	({ ownerKind: "account", ownerId: accountId, kind: "slack-token" }) as const;

const json = (value: unknown, status = "200 OK"): Buffer => {
	const body = typeof value === "string" ? value : JSON.stringify(value);
	return Buffer.from(
		`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
	);
};

async function tokenWorks(fake: SlackSocketFake, token: Token): Promise<boolean> {
	const response = await fake.fetch(
		token === "user" ? "/api/auth.test" : "/api/apps.connections.open",
		{
			method: "POST",
			headers: { authorization: `Bearer ${token === "user" ? fake.userToken : fake.appToken}` },
		},
	);
	return ((await response.json()) as { ok: boolean }).ok;
}

const confirm = (request: SlackWireRequest): Promise<void> =>
	request.end(json({ ok: true, revoked: true }));

// The fake has no auth.revoke route yet: this one ends the token in the fake's own state.
async function slack(request: SlackWireRequest): Promise<void> {
	const test = current;
	const bearer = request.headers.find(([name]) => name.toLowerCase() === "authorization")?.[1];
	const secrets = {
		user: test?.fake.userToken,
		app: test?.fake.appToken,
		other: otherToken.accessToken,
	};
	const token = (["user", "app", "other"] as const).find(
		(kind) => bearer === `Bearer ${secrets[kind]}`,
	);
	if (!test || !token || `${request.method} ${request.target}` !== "POST /api/auth.revoke")
		return request.destroy();
	test.log.push(`revoke ${token}, account ${status(test.accountId)}`);
	const scripted = test.answers[token];
	if (scripted) return scripted(request);
	if (token === "other") return request.destroy();
	const alive = await tokenWorks(test.fake, token);
	if (alive) test.fake.revoke(token);
	await request.end(
		json(alive ? { ok: true, revoked: true } : { ok: false, error: "token_revoked" }),
	);
}

beforeAll(async () => {
	base = await fixture({ extraMigrations: { credentials: credentialMigrations } });
	server = await slackWireServer();
	void (async () => {
		for (;;) await slack(await server.nextRequest());
	})().catch(() => undefined);
}, 60_000);
afterEach(async () => {
	current = undefined;
	for (const fake of fakes.splice(0)) await fake.close();
});
afterAll(async () => {
	await server.close();
	await base.close();
});

const rows = <T>(sql: string, ...values: string[]): T[] =>
	base.native.store.read((db) => db.all<T>(sql, values));
const sends = (accountId: string): string[] =>
	rows<{ state: string }>(
		"SELECT state FROM main.outbox WHERE account_id=? ORDER BY state",
		accountId,
	).map((row) => row.state);
const status = (accountId: string): string => base.readAccount(accountId)?.account.status ?? "gone";
const credentials = (accountId: string): number =>
	rows("SELECT id FROM main.credentials WHERE owner_id=?", accountId).length;

function setState(outboxId: string, state: string): void {
	base.native.store.write((tx) =>
		tx.run("UPDATE main.outbox SET state=? WHERE id=?", [state, outboxId]),
	);
}

function addSend(accountId: string, state: string): string {
	const id = newId();
	const { draftId } = base.candidate({ channel: "chat", account: null }).binding;
	base.native.store.write((tx) =>
		tx.run(
			"INSERT INTO main.outbox(id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq,mac) VALUES(?,?,?,?,?,'now','{}',1,?)",
			[id, native.owner(base.native), accountId, draftId, state, "0".repeat(64)],
		),
	);
	return id;
}

/** Stores the other user token in place of the first one or in a second row. */
function storeOther(test: Case, where: string): void {
	const binding = userBinding(test.accountId);
	const { vault } = test.parts;
	base.native.store.write((tx) => {
		if (where !== "a second row") {
			const { reference } = vault.describeBindingInTransaction(tx, binding);
			if (where === "the same row")
				return vault.replaceInTransaction(tx, reference, binding, otherToken);
			vault.purgeInTransaction(tx, reference, binding);
		}
		vault.createInTransaction(tx, binding, otherToken);
	});
}

async function openHub(): Promise<HubLifecycle> {
	const lifecycle = createHubLifecycle({ clock: systemClock });
	await lifecycle.unlock(async () => ({ close: () => undefined }));
	return lifecycle;
}

/** A Slack account with both tokens and one message in each given state. */
async function slackCase(states: readonly string[] = ["APPROVED"]): Promise<Case> {
	const fake = createSlackSocketFake();
	fakes.push(fake);
	const f = base.native;
	const userId = native.owner(f);
	const accountId = newId();
	base.seedAccount({
		id: accountId,
		userId,
		alias: "dytest-slack",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: base.time.wall,
		pluginInstanceId: newId(),
		channel: "chat",
		teamId: "TDYTEST01",
		selfUserId: "UDYTEST01",
	});
	for (const state of states) addSend(accountId, state);
	const vault = new CredentialVault(f.store, f.audit, f.key);
	const owner = { ownerKind: "account", ownerId: accountId } as const;
	f.store.write((tx) => {
		vault.createInTransaction(
			tx,
			{ ...owner, kind: "slack-token" },
			{ kind: "slack-token", accessToken: fake.userToken, expiresAt: null },
		);
		vault.createInTransaction(
			tx,
			{ ...owner, kind: "slack-app-token" },
			{ kind: "slack-app-token", accessToken: fake.appToken },
		);
	});
	const database = base.accountDatabase;
	const log: string[] = [];
	const test: Case = {
		accountId,
		userId,
		fake,
		log,
		answers: {},
		parts: {
			lifecycle: await openHub(),
			database,
			accounts: base.accounts,
			audit: f.audit,
			jobs: new JobQueue(database, new EventLog(database, systemClock.wallMs), systemClock),
			vault,
			clock: systemClock,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			cancelSend(outboxId) {
				const [row] = rows<{ state: string }>("SELECT state FROM main.outbox WHERE id=?", outboxId);
				log.push(`cancel ${row?.state}, account ${status(accountId)}`);
				setState(outboxId, "CANCELLED");
			},
			async stopAccount() {
				log.push(`stop, account ${status(accountId)}`);
			},
			async purge() {
				log.push(`purge, credentials ${credentials(accountId)}`);
				return { messages: 3, threads: 1 };
			},
		},
		run: (change = {}) =>
			server.withNetwork(() =>
				createSlackDisconnect(test.parts).run({
					userId,
					accountId,
					forgetUnconfirmed: false,
					...change,
				}),
			),
	};
	current = test;
	return test;
}

const FULL_LOG = [
	"cancel APPROVED, account active",
	"stop, account disconnecting",
	"revoke user, account disconnecting",
	"revoke app, account disconnecting",
	"purge, credentials 0",
];
const OTHER_REVOKE = "revoke other, account disconnecting";

describe("Slack disconnect", () => {
	it("cancels, stops, revokes, forgets and purges in that order and counts what it deleted", async () => {
		const test = await slackCase([
			"PENDING_APPROVAL",
			"APPROVED",
			"SCHEDULED",
			"RETRY_WAIT",
			"SENDING",
			"UNKNOWN",
			"SENT",
		]);
		const other = addSend(newId(), "APPROVED");
		const job = (kind: JobKind): string =>
			test.parts.database.write(
				(scope) =>
					test.parts.jobs.enqueue(scope, {
						id: newId(),
						accountId: test.accountId,
						ownerId: test.userId,
						kind,
						refId: newId(),
					}).id,
			);
		const [sync, retention] = [job("sync"), job("retention")];

		const report = await test.run();

		expect(report).toEqual({
			finished: true,
			userToken: "confirmed",
			appToken: "confirmed",
			unresolvedSends: 2,
			deletedCredentials: 2,
			deleted: { messages: 3, threads: 1 },
		});
		expect(test.log.splice(0, 3).sort()).toEqual([
			"cancel APPROVED, account active",
			"cancel RETRY_WAIT, account active",
			"cancel SCHEDULED, account active",
		]);
		expect(test.log).toEqual(FULL_LOG.slice(1));
		expect(sends(test.accountId)).toEqual([
			"CANCELLED",
			"CANCELLED",
			"CANCELLED",
			"PENDING_APPROVAL",
			"SENDING",
			"SENT",
			"UNKNOWN",
		]);
		expect(rows("SELECT state FROM main.outbox WHERE id=?", other)).toEqual([
			{ state: "APPROVED" },
		]);
		expect(rows("SELECT state FROM main.jobs WHERE id=?", sync)).toEqual([{ state: "CANCELLED" }]);
		expect(rows("SELECT state FROM main.jobs WHERE id=?", retention)).toEqual([
			{ state: "PENDING" },
		]);
		for (const token of ["user", "app"] as const) {
			expect(await tokenWorks(test.fake, token)).toBe(false);
			expect(
				rows(
					"SELECT 1 AS found FROM main.audit_events WHERE action=? AND json_extract(refs,'$.account')=?",
					`slack.revoke.${token}.confirmed`,
					test.accountId,
				),
			).toEqual([{ found: 1 }]);
		}
	});

	it.each(AccountStatus.options)("disconnects an account that is %s", async (before) => {
		const test = await slackCase();
		const lost = before === "credential_lost";
		base.replaceAccount(test.accountId, (account) => ({
			...account,
			status: before,
			deletionDeadline: lost ? base.time.wall + 14 * 86_400_000 : null,
		}));
		expect(await test.run()).toMatchObject({ finished: true, deletedCredentials: 2 });
		expect(test.log).toEqual([`cancel APPROVED, account ${before}`, ...FULL_LOG.slice(1)]);
		expect(base.readAccount(test.accountId)?.account).toMatchObject({
			status: "disconnecting",
			deletionDeadline: null,
		});
	});

	it("refuses and changes nothing while the hub is locked, then finishes once it is open", async () => {
		const test = await slackCase();
		const lifecycle = createHubLifecycle({ clock: systemClock });
		test.parts = { ...test.parts, lifecycle };
		const audit = "SELECT count(*) AS n FROM main.audit_events";
		const before = [rows(audit), base.readAccount(test.accountId)];
		await expect(test.run()).rejects.toMatchObject({ code: "HUB_LOCKED" });
		expect([rows(audit), base.readAccount(test.accountId)]).toEqual(before);
		expect(test.log).toEqual([]);
		expect(sends(test.accountId)).toEqual(["APPROVED"]);
		await lifecycle.unlock(async () => ({ close: () => undefined }));
		expect(await test.run()).toMatchObject({ finished: true });
		expect(test.log).toEqual(FULL_LOG);
	});

	it("goes no further while a message is still waiting after its cancel", async () => {
		const test = await slackCase(["RETRY_WAIT"]);
		test.parts = { ...test.parts, cancelSend: () => ({ cancelled: true }) };
		await expect(test.run()).rejects.toMatchObject({ step: "cancel" });
		expect(test.log).toEqual([]);
		expect(status(test.accountId)).toBe("active");
		expect(credentials(test.accountId)).toBe(2);
	});

	it("also cancels a message whose open send ended in a retry while the account was stopping", async () => {
		const test = await slackCase([]);
		const open = addSend(test.accountId, "SENDING");
		test.parts = {
			...test.parts,
			stopAccount: async () => setState(open, "RETRY_WAIT"),
		};
		expect(await test.run()).toMatchObject({ finished: true, unresolvedSends: 0 });
		expect(test.log[0]).toBe("cancel RETRY_WAIT, account disconnecting");
		expect(sends(test.accountId)).toEqual(["CANCELLED"]);
	});

	it.each([
		["a confirmation", json({ ok: true, revoked: true }), "confirmed"],
		["a token that is already dead", json({ ok: false, error: "token_revoked" }), "confirmed"],
		["a token or an address Slack refuses", json({ ok: false, error: "invalid_auth" }), "unknown"],
		["a call that revoked nothing", json({ ok: true, revoked: false }), "failed"],
		["a known refusal", json({ ok: false, error: "missing_scope" }), "failed"],
		["a rate limit", json({ ok: false, error: "ratelimited" }, "429 Too Many Requests"), "failed"],
		["success without a revoke result", json({ ok: true }), "unknown"],
		["a fatal error", json({ ok: false, error: "fatal_error" }), "unknown"],
		["an unknown error", json({ ok: false, error: "dytest_new_error" }), "unknown"],
		["a server error", json({ ok: true, revoked: true }, "500 Internal Server Error"), "unknown"],
		["a redirect", json({ ok: true, revoked: true }, "302 Found"), "unknown"],
		["text that isn't JSON", json("DYTEST not json"), "unknown"],
		["an oversized answer", json({ ok: true, revoked: true, pad: "x".repeat(70_000) }), "unknown"],
		["a closed connection", undefined, "unknown"],
	] as const)("reports %s as it is", async (_name, bytes, outcome) => {
		const test = await slackCase([]);
		test.answers.user = async (request) => (bytes ? request.end(bytes) : request.destroy());
		expect(await test.run()).toMatchObject({
			finished: outcome === "confirmed",
			userToken: outcome,
			appToken: "confirmed",
		});
		expect(credentials(test.accountId)).toBe(outcome === "confirmed" ? 0 : 2);
	});

	it("cuts off an answer that keeps coming", async () => {
		const test = await slackCase([]);
		let cut = false;
		test.answers.user = async (request) => {
			const head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n";
			await request.write(Buffer.from(head + "x".repeat(70_000))).catch(() => undefined);
			cut = await Promise.race([request.closed.then(() => true), delay(3_000, false)]);
			request.destroy();
		};
		expect(await test.run()).toMatchObject({ finished: false, userToken: "unknown" });
		expect(cut).toBe(true);
	});

	it("reports unknown when Slack doesn't answer in time", async () => {
		const test = await slackCase([]);
		let expire: () => void = () => undefined;
		const clock: TimerClock = {
			...systemClock,
			after: () => new Promise((resolve) => (expire = resolve)),
		};
		test.parts = { ...test.parts, clock };
		test.answers.user = async () => expire();
		expect(await test.run()).toMatchObject({ finished: false, userToken: "unknown" });
	});

	it("reports failed when nothing could be sent to Slack", async () => {
		const test = await slackCase([]);
		const offline = {
			resolve: async () => {
				throw new Error("DYTEST offline");
			},
		};
		const report = await withNetworkTestHooks(offline, () =>
			createSlackDisconnect(test.parts).run({
				userId: test.userId,
				accountId: test.accountId,
				forgetUnconfirmed: false,
			}),
		);
		expect(report).toMatchObject({ finished: false, userToken: "failed", appToken: "failed" });
		expect(credentials(test.accountId)).toBe(2);
	});

	it("keeps an unconfirmed token until the owner goes on, and still reports it", async () => {
		const test = await slackCase([]);
		test.answers.user = async (request) => request.destroy();
		expect(await test.run()).toEqual({
			finished: false,
			userToken: "unknown",
			appToken: "confirmed",
			unresolvedSends: 0,
			deletedCredentials: 0,
			deleted: null,
		});
		expect(test.log.splice(0)).toEqual(FULL_LOG.slice(1, 4));
		expect(await test.run({ forgetUnconfirmed: true })).toMatchObject({
			finished: true,
			userToken: "unknown",
			appToken: "confirmed",
			deletedCredentials: 2,
		});
		expect(test.log).toEqual([FULL_LOG[1], FULL_LOG[2], FULL_LOG[4]]);
	});

	it.each(["a new row", "the same row"])(
		"asks Slack again about a token stored in %s after the confirmed revoke",
		async (row) => {
			const test = await slackCase([]);
			test.answers.app = async (request) => request.destroy();
			expect(await test.run()).toMatchObject({ finished: false, userToken: "confirmed" });
			storeOther(test, row);
			expect(await test.run()).toMatchObject({ finished: false, userToken: "unknown" });
		},
	);

	it.each([
		["a new row", "user"],
		["the same row", "user"],
		["a new row", "app"],
		["the same row", "app"],
	] as const)(
		"forgets nothing when a token is stored in %s while Slack answers about the %s token",
		async (row, asked) => {
			const test = await slackCase([]);
			test.answers[asked] = async (request) => {
				storeOther(test, row);
				await confirm(request).catch(() => undefined);
			};
			await expect(test.run({ forgetUnconfirmed: true })).rejects.toMatchObject({ step: "forget" });
			expect(credentials(test.accountId)).toBe(2);
			expect(test.log.splice(0)).toEqual(FULL_LOG.slice(1, 4));
			test.answers.other = confirm;
			expect(await test.run()).toMatchObject({ finished: true, userToken: "confirmed" });
			expect(test.log).toEqual([FULL_LOG[1], OTHER_REVOKE, FULL_LOG[4]]);
		},
	);

	it("revokes two user tokens one by one and asks only about the second after a stop", async () => {
		const test = await slackCase([]);
		const parts = test.parts;
		storeOther(test, "a second row");
		test.answers.user = test.answers.other = async (request) => {
			void (parts.lifecycle as HubLifecycle).stop("dytest");
			await confirm(request);
		};
		await expect(test.run()).rejects.toMatchObject({ code: "HUB_STOPPING" });
		expect(test.log).toHaveLength(2);
		test.answers.user = test.answers.other = confirm;
		test.parts = { ...parts, lifecycle: await openHub() };
		expect(await test.run()).toMatchObject({
			finished: true,
			userToken: "confirmed",
			deletedCredentials: 3,
		});
		expect(test.log.toSorted()).toEqual(
			[...FULL_LOG.slice(1), FULL_LOG[1], OTHER_REVOKE].toSorted(),
		);
	});

	it.each([
		["unknown", "confirmed", "unknown"],
		["confirmed", "failed", "failed"],
		["failed", "unknown", "failed"],
	] as const)(
		"reports one %s and then one %s revoke of two user tokens as %s",
		async (first, second, userToken) => {
			const test = await slackCase([]);
			storeOther(test, "a second row");
			const outcomes: string[] = [first, second];
			test.answers.user = test.answers.other = async (request) => {
				const outcome = outcomes.shift();
				if (outcome === "unknown") return request.destroy();
				await request.end(json({ ok: true, revoked: outcome === "confirmed" }));
			};
			const report = { finished: true, userToken, deletedCredentials: 3 };
			expect(await test.run({ forgetUnconfirmed: true })).toMatchObject(report);
			// Now no token is left, so this one comes from the audit log alone.
			expect(await test.run()).toMatchObject(report);
		},
	);

	it.each<[string, (tx: SqlTransaction, test: Case) => unknown]>([
		[
			"two tokens of one kind",
			(tx, { accountId, parts }) =>
				parts.vault.createInTransaction(tx, userBinding(accountId), otherToken),
		],
		[
			"an unfinished token refresh",
			(tx, { accountId }) =>
				tx.run(
					"UPDATE main.credentials SET status='refreshing' WHERE owner_id=? AND kind='slack-token'",
					[accountId],
				),
		],
	])("forgets no token because of %s until the owner goes on", async (_name, change) => {
		const test = await slackCase([]);
		base.native.store.write((tx) => change(tx, test));
		const stored = credentials(test.accountId);
		expect(await test.run()).toMatchObject({ finished: false, userToken: "unknown" });
		expect(credentials(test.accountId)).toBe(stored);
		expect(await test.run({ forgetUnconfirmed: true })).toMatchObject({
			finished: true,
			userToken: "unknown",
			deletedCredentials: stored,
		});
	});

	it.each([
		["the cancel", 0, FULL_LOG],
		["the stop", 1, FULL_LOG.slice(1)],
		["the first revoke", 2, [FULL_LOG[1], ...FULL_LOG.slice(3)]],
		["the second revoke", 3, [FULL_LOG[1], FULL_LOG[4]]],
		["the purge", 4, [FULL_LOG[1], FULL_LOG[4]]],
	])("continues after a crash in %s without repeating a finished step", async (_name, at, rest) => {
		const test = await slackCase();
		const parts = test.parts;
		const crash = (): never => {
			throw new Error("DYTEST crash");
		};
		// A revoke that Slack has answered ends with a stopping hub, which starts no further step.
		const stopHub = (token: Token) => async (request: SlackWireRequest) => {
			void (parts.lifecycle as HubLifecycle).stop("dytest");
			test.fake.revoke(token);
			await request.end(json({ ok: true, revoked: true }));
		};
		if (at === 0) test.parts = { ...parts, cancelSend: crash };
		if (at === 1) test.parts = { ...parts, stopAccount: async () => crash() };
		if (at === 2) test.answers.user = stopHub("user");
		if (at === 3) test.answers.app = stopHub("app");
		if (at === 4) test.parts = { ...parts, purge: async () => crash() };
		await expect(test.run()).rejects.toMatchObject({
			code: at === 2 || at === 3 ? "HUB_STOPPING" : "SLACK_DISCONNECT_UNAVAILABLE",
		});
		expect(test.log.splice(0)).toEqual(
			at === 0 ? [] : FULL_LOG.slice(0, at === 1 ? 1 : at === 4 ? 4 : at + 1),
		);

		test.answers.user = test.answers.app = undefined;
		test.parts = { ...parts, lifecycle: await openHub() };
		expect(await test.run()).toEqual({
			finished: true,
			userToken: "confirmed",
			appToken: "confirmed",
			unresolvedSends: 0,
			deletedCredentials: 2,
			deleted: { messages: 3, threads: 1 },
		});
		expect(test.log).toEqual(rest);
	});

	it("finishes a purge that crashed after it had already removed the account", async () => {
		const test = await slackCase();
		const parts = test.parts;
		test.answers.user = async (request) => request.destroy();
		test.parts = {
			...parts,
			async purge() {
				parts.database.write((scope) => {
					const generation = parts.accounts.get(scope, test.userId, test.accountId)?.generation;
					parts.accounts.retire(scope, test.userId, test.accountId, generation ?? 0);
				});
				throw new Error("DYTEST crash");
			},
		};
		await expect(test.run({ forgetUnconfirmed: true })).rejects.toMatchObject({ step: "purge" });
		expect(status(test.accountId)).toBe("gone");
		test.log.splice(0);
		test.parts = parts;
		await expect(test.run({ userId: newId() })).rejects.toMatchObject({ step: "account" });
		expect(await test.run()).toMatchObject({
			finished: true,
			userToken: "unknown",
			appToken: "confirmed",
			deletedCredentials: 2,
		});
		expect(test.log).toEqual(["stop, account gone", FULL_LOG[4]]);
	});

	it("finishes an account without tokens and data, and reports both tokens as unknown", async () => {
		const test = await slackCase([]);
		base.native.store.write((tx) =>
			test.parts.vault.purgeOwnerInTransaction(tx, {
				ownerKind: "account",
				ownerId: test.accountId,
			}),
		);
		test.parts = { ...test.parts, purge: async () => ({}) };
		expect(await test.run()).toEqual({
			finished: true,
			userToken: "unknown",
			appToken: "unknown",
			unresolvedSends: 0,
			deletedCredentials: 2,
			deleted: {},
		});
		expect(test.log).toEqual([FULL_LOG[1]]);
	});

	it.each([undefined, { messages: -1 }, { messages: "3" }])(
		"never counts a purge that answers %j as finished",
		async (answer) => {
			const test = await slackCase([]);
			test.parts = { ...test.parts, purge: async () => answer as never };
			await expect(test.run()).rejects.toMatchObject({ step: "purge" });
		},
	);

	it("refuses another user's account, an email account, also a removed one, and a second run at the same time", async () => {
		const test = await slackCase();
		await expect(test.run({ userId: newId() })).rejects.toMatchObject({ step: "account" });
		const { account } = base.candidate();
		await expect(test.run({ accountId: account.id })).rejects.toMatchObject({ step: "account" });
		base.accountDatabase.write((scope) => {
			const leaving = { ...account, status: "disconnecting" } as const;
			const { generation } = base.accounts.replace(scope, leaving, 1);
			base.accounts.retire(scope, test.userId, account.id, generation);
		});
		await expect(test.run({ accountId: account.id })).rejects.toMatchObject({ step: "account" });
		expect(test.log).toEqual([]);
		const service = createSlackDisconnect(test.parts);
		const request = { userId: test.userId, accountId: test.accountId, forgetUnconfirmed: false };
		const [first, second] = await server.withNetwork(() =>
			Promise.allSettled([service.run(request), service.run(request)]),
		);
		expect(first).toMatchObject({ status: "fulfilled", value: { finished: true } });
		expect(second).toMatchObject({ status: "rejected", reason: { step: "account" } });
		expect(test.log).toEqual(FULL_LOG);
	});

	it("doesn't believe a confirmation in a changed audit log", async () => {
		const test = await slackCase([]);
		test.answers.user = test.answers.app = async (request) => request.destroy();
		expect(await test.run()).toMatchObject({ finished: false, userToken: "unknown" });
		const relabel = (from: string, to: string): void => {
			const { filename, key } = base.native;
			const raw = openEncrypted({ filename, nativeBinding }, key);
			try {
				raw.exec("DROP TRIGGER IF EXISTS audit_no_update");
				const { changes } = raw
					.prepare(
						"UPDATE audit_events SET action=? WHERE action=? AND json_extract(refs,'$.account')=?",
					)
					.run(to, from, test.accountId);
				expect(changes).toBe(1);
			} finally {
				raw.close();
			}
		};
		const [unknown, confirmed] = ["slack.revoke.user.unknown", "slack.revoke.user.confirmed"];
		relabel(unknown, confirmed);
		await expect(test.run()).rejects.toMatchObject({ step: "revoke" });
		relabel(confirmed, unknown);

		test.answers.user = confirm;
		test.answers.app = async (request) => {
			relabel("account.created", "account.renamed");
			await confirm(request);
		};
		await expect(test.run()).rejects.toMatchObject({ step: "forget" });
		relabel("account.renamed", "account.created");
		expect(credentials(test.accountId)).toBe(2);
	});
});
