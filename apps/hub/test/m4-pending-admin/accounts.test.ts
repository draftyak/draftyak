import { copyFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import type { OperationRequest, SignedEnvelope } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminAcceptContext } from "../../src/identity/challenges-admin.ts";
import type { NativeApprovalPorts } from "../../src/identity/native-account-approvals.ts";
import type {
	AccountConnectPort,
	AccountDisconnectPort,
} from "../../src/identity/pending-admin/accounts.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { TimerClock } from "../../src/kernel/clock.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "./service-fixture.ts";

requireLoopbackNetworkGuard();
const { count, envelope, refusal, refusalOf, refused, row, SAS } = await import("./fixture.ts");
const { native, serviceFixture } = await import("./service-fixture.ts");
const { FakeClock, settle } = await import("../kernel/fake-clock.ts");
const { NativeAccounts } = await import("../../src/accounts/records.ts");
const { Authorizer } = await import("../../src/authz/authorizer.ts");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { EventLog } = await import("../../src/events/log.ts");
const { createNativeApprovalsHandle } = await import(
	"../../src/identity/native-account-approvals.ts"
);
const { consumeAccountApproval } = await import("../../src/identity/pending-admin/accounts.ts");
const { MAX_DEVICE_PENDING_ADMIN } = await import("../../src/identity/pending-admin/records.ts");
const { createPendingAdminService } = await import("../../src/identity/pending-admin/service.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { checkWait } = await import("../../src/kernel/clock.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { openEncrypted } = await import("../../src/store/open.ts");
const { nativeBinding } = await import("../store/helpers.ts");
const { checkChallenge } = await import("@draftyak/protocol/device-api");

const ADDRESS = "dytest-kestrel@example.invalid";
const OTHER = "dytest-osprey@example.invalid";
const ALIAS = "dytest-kestrel";
const TOKEN = "DYTEST-token-kestrel";
const WORKSPACE = { channel: "chat", teamId: "TDYTEST0001", selfUserId: "UDYTEST0001" } as const;
const UNAVAILABLE = refused("UNAVAILABLE");
const STALE = refused("STALE");
const NOT_FOUND = refused("NOT_FOUND");
const SPENT = refused("CHALLENGE_INVALID");

/** A channel's own refusal. Its text must never leave the hub. */
class ChannelError extends Error {
	readonly code: string;
	constructor(code: string) {
		super(`DYTEST ${ADDRESS} ${ALIAS} ${TOKEN}`);
		this.code = code;
	}
}

const fixtures: ServiceFixture[] = [];
const sessions: HubSession[] = [];
async function setup(): Promise<ServiceFixture> {
	const f = await serviceFixture();
	fixtures.push(f);
	sessions.push(f.session);
	return f;
}
/** Ids only: nobody's address or name, and no token. */
function expectQuiet(kept: string): void {
	for (const secret of [ADDRESS, OTHER, ALIAS, TOKEN, "TDYTEST", "UDYTEST", "dytest-owner"])
		expect(kept).not.toContain(secret);
}
afterEach(async () => {
	try {
		for (const { store, audit } of sessions.splice(0))
			store.read((db) => {
				expectQuiet(JSON.stringify(db.all("SELECT * FROM main.events")));
				expectQuiet(audit.exportVerifiedJsonl(db).jsonl);
			});
	} finally {
		for (const f of fixtures.splice(0)) await f.close();
	}
});

/** Stands in for a channel: one finished sign-in, and a purge that goes on after its account is gone. */
function channel(f: Pick<ServiceFixture, "session" | "key" | "time" | "clock" | "device">) {
	const { store, audit, devices } = f.session;
	const wall = (): number => f.time.wall;
	const { ownerUserId, epoch } = devices.currentState();
	const owner = ownerUserId ?? expect.unreachable("DYTEST owner missing");
	const database = new WorkDatabase(store);
	const accounts = new NativeAccounts(database, new EventLog(database, wall), audit, wall);
	const authorizer = new Authorizer(devices);
	const vault = new CredentialVault(store, audit, f.key, f.clock);
	const write = <T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T =>
		database.write((scope) => work(scope, database.sql(scope)));
	const signIn = { peer: f.device.peer, version: 1, expiresAt: wall() + 600_000 };
	const account: Account = {
		id: newId(wall()),
		userId: owner,
		alias: ALIAS,
		mode: "read_only",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: wall(),
		pluginInstanceId: newId(wall()),
		channel: "email",
		address: ADDRESS,
	};
	const connect: AccountConnectPort = {
		write,
		review(peer, accountId) {
			try {
				store.read((db) => authorizer.requirePeerKind(db, peer, "account.connect"));
			} catch {
				throw new ChannelError("FORBIDDEN");
			}
			if (peer !== signIn.peer || accountId !== account.id) throw new ChannelError("NOT_FOUND");
			if (wall() >= signIn.expiresAt) throw new ChannelError("STALE");
			const { id, userId, status, deletionDeadline, createdAt, ...shown } = account;
			return { subject: { v: 1, account: id, ownerUserId: userId, ...shown }, ...signIn };
		},
		complete(scope, context) {
			const { deviceId } = consumeAccountApproval(context, database.sql(scope), scope);
			save(scope, account, deviceId);
		},
	};
	const save = (scope: WorkScope, value: Account, device: string): void => {
		accounts.create(scope, value);
		vault.createInTransaction(
			database.sql(scope),
			{ ownerKind: "account", ownerId: value.id, kind: "gmail-oauth" },
			{ kind: "gmail-oauth", accessToken: TOKEN, refreshToken: TOKEN, expiresAt: wall() + 1 },
			{ kind: "device", id: device },
		);
	};
	const purge = {
		steps: [] as string[],
		/** What a step waits for. */
		hold: {} as { run?: Promise<unknown>; gone?: Promise<unknown> },
	};
	const saved = (scope: WorkScope, accountId: string) =>
		accounts.get(scope, owner, accountId) ?? expect.unreachable("DYTEST account missing");
	const disconnect: AccountDisconnectPort = {
		write,
		preview: (accountId) =>
			write((scope) => {
				const { account: found, generation } = saved(scope, accountId);
				const { pluginInstanceId, mode } = found;
				return { account: { accountId, generation, pluginInstanceId, ownerEpoch: epoch, mode } };
			}),
		beginInTransaction(scope, { accountId, generation }) {
			const { account: found } = saved(scope, accountId);
			accounts.replace(scope, { ...found, status: "disconnecting" }, generation);
		},
		async run(accountId, signal) {
			const stopped = new Promise((resolve) =>
				signal.addEventListener("abort", resolve, { once: true }),
			);
			const step = async (name: "run" | "gone"): Promise<void> => {
				purge.steps.push(`${name} ${accountId}`);
				await Promise.race([purge.hold[name], stopped]);
				if (!signal.aborted) return;
				await new Promise(setImmediate);
				purge.steps.push(`stopped ${accountId}`);
				throw new ChannelError("GMAIL_PURGE_FAILED");
			};
			await step("run");
			write((scope) => {
				const left = accounts.get(scope, owner, accountId);
				if (left) accounts.retire(scope, owner, accountId, left.generation);
			});
			await step("gone");
		},
	};
	return { account, signIn, connect, write, save, database, disconnect, purge };
}

/** The channel undoes the change after all and doesn't say so. */
function takenBack<T>(
	{ write }: Pick<AccountDisconnectPort, "write">,
	work: (scope: WorkScope, sql: SqlTransaction) => T,
): T {
	try {
		return write((scope, sql) => {
			work(scope, sql);
			throw new ChannelError("GMAIL_DISCONNECT_REFUSED");
		});
	} catch {
		return undefined as T;
	}
}

const connecting = (id: string): OperationRequest => ({ kind: "account.connect", ids: [id] });
const disconnecting = (id: string): OperationRequest => ({ kind: "account.disconnect", ids: [id] });
const message = (f: ServiceFixture, id: string) =>
	f.session.store.read((db) =>
		db.get<{ state: string }>("SELECT * FROM main.outbox WHERE id=?", [id]),
	);
/** Another program at work in the hub's files, or in a copy of them. */
function elsewhere<T>(
	f: ServiceFixture,
	work: (db: ReturnType<typeof openEncrypted>) => T,
	filename: string = f.files.database,
): T {
	const db = openEncrypted({ filename, nativeBinding }, f.key);
	try {
		return work(db);
	} finally {
		db.close();
	}
}
const change = (f: ServiceFixture, sql: string): void => elsewhere(f, (db) => void db.exec(sql));
/** Every row of every table. */
const contents = (f: ServiceFixture, filename?: string): unknown =>
	elsewhere(
		f,
		(db) =>
			(
				db
					.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' ORDER BY name")
					.all() as { name: string }[]
			).map(({ name }) => [name, db.prepare(`SELECT * FROM main."${name}" ORDER BY 1`).all()]),
		filename,
	);
/** What the approval window does: request, review, check the challenge against it, sign. */
function approval(
	f: ServiceFixture,
	service: PendingAdminService,
	request: OperationRequest,
	device: TestDevice = f.device,
) {
	const { id } = service.open(device.peer, request);
	const review = service.review(device.peer, id);
	const asked = { kind: "admin.v1", id } as const;
	const challenge = service.challenge(device.peer, asked);
	const facts = { hub: f.session.identity.hid, device: native.idOf(device) };
	expect(checkChallenge(challenge, review, asked, facts)).toBe(true);
	const accept = (pin?: string) =>
		service.accept(device.peer, "admin.v1", envelope(challenge, device, pin));
	return { id, review, challenge, accept };
}
function expectStale(f: ServiceFixture, service: PendingAdminService, id: string): void {
	expect(refusal(() => service.review(f.device.peer, id))).toEqual(STALE);
	expect(refusal(() => service.challenge(f.device.peer, { kind: "admin.v1", id }))).toEqual(STALE);
}
function expectNotConnected(f: ServiceFixture, id: string): void {
	expect(count(f, "accounts")).toBe(0);
	expect(count(f, "credentials")).toBe(0);
	expect(row(f, id)?.consumed_at).toBeNull();
}
/** A second device with every right, confirmed by the first. */
async function secondDevice(f: ServiceFixture): Promise<TestDevice> {
	const device = await f.candidate();
	const service = f.create({ pairConfirmSas: () => SAS });
	const { id } = service.open(f.device.peer, {
		kind: "pair-confirm",
		ids: [native.idOf(device)],
		preset: "desktop",
	});
	const challenge = service.challenge(f.device.peer, { kind: "pair-confirm.v1", id });
	await service.accept(f.device.peer, "pair-confirm.v1", envelope(challenge, f.device));
	return device;
}

/** A finished sign-in that the owner has reviewed and signed; `accept` sends the signature. */
async function signedIn(
	change: (channelOf: ReturnType<typeof channel>) => Partial<AccountConnectPort> = () => ({}),
	prepare?: (f: ServiceFixture) => Promise<unknown>,
) {
	const f = await setup();
	const prepared = await prepare?.(f);
	const own = channel(f);
	const connect = { ...own.connect, ...change(own) };
	const service = f.create({ connect: () => connect });
	const request = connecting(own.account.id);
	return { f, prepared, ...own, service, request, ...approval(f, service, request) };
}

describe("connecting an account", () => {
	it.each([
		["mailbox", { channel: "email", address: ADDRESS }],
		["workspace", WORKSPACE],
	])(
		"saves a %s, its credential and the spent approval together, once",
		async (_name, identity) => {
			const { f, account, service, request, id, review, accept } = await signedIn(({ account }) => {
				Reflect.deleteProperty(account, "address");
				Object.assign(account, identity);
				return {};
			});
			expect(review).toMatchObject({
				kind: "account.connect",
				digest: row(f, id)?.target_digest,
				subject: { account: account.id, alias: ALIAS, ...identity },
				remainingMs: 120_000,
			});
			expectNotConnected(f, id);

			expect(await accept()).toEqual({ kind: "admin.v1", id });
			expect(f.account(account.id)).toEqual(account);
			expect(count(f, "credentials")).toBe(1);
			expect(row(f, id)?.consumed_at).toBe(f.time.wall);
			expect(f.auditLog()).toContain("admin.account_connect.approved");

			expect(await refusalOf(accept())).toEqual(SPENT);
			expectStale(f, service, id);
			expect(count(f, "accounts")).toBe(1);
			// It no longer counts as one of the device's open operations.
			for (let opened = 0; opened < MAX_DEVICE_PENDING_ADMIN; opened++)
				service.open(f.device.peer, request);
		},
	);

	it.each(["address", "sign-in"])("refuses once the reviewed %s has changed", async (changed) => {
		const { f, account, signIn, service, id, accept } = await signedIn();
		if (changed === "address") Object.assign(account, { address: OTHER });
		else signIn.version++;
		expectStale(f, service, id);
		expect(await refusalOf(accept())).toEqual(STALE);
		expectNotConnected(f, id);
		// Changing it back doesn't bring the refused challenge back.
		Object.assign(account, { address: ADDRESS });
		signIn.version = 1;
		expect(await refusalOf(accept())).toEqual(SPENT);
		expectNotConnected(f, id);
	});

	it.each(["address", "mode", "id", "status"] as const)(
		"refuses when the channel saves another %s than the owner saw",
		async (field) => {
			const other = {
				address: OTHER,
				mode: "full" as const,
				id: newId(),
				status: "disconnecting" as const,
			};
			const { f, id, accept } = await signedIn(({ account, save, database }) => ({
				complete(scope, context) {
					const { deviceId } = consumeAccountApproval(context, database.sql(scope), scope);
					save(scope, { ...account, [field]: other[field] }, deviceId);
				},
			}));
			expect(await refusalOf(accept())).toEqual(STALE);
			expectNotConnected(f, id);
		},
	);

	it("undoes everything when the channel stops before the commit, and lets it be repeated", async () => {
		const contexts: AdminAcceptContext[] = [];
		let fault: "fails" | "goes on later" | "ignores the approval" | undefined;
		const { f, id, accept } = await signedIn(({ account, connect, save, database }) => ({
			complete(scope, context) {
				contexts.push(context);
				if (fault === "ignores the approval") return save(scope, account, native.idOf(f.device));
				const sql = database.sql(scope);
				const expectUntold = (...of: Parameters<typeof consumeAccountApproval>) =>
					expect(refusal(() => consumeAccountApproval(...of))).toEqual(UNAVAILABLE);
				expectUntold(context, { ...sql }, scope);
				expectUntold(context, sql, { sql });
				connect.complete(scope, context);
				// An approval is told once, and an earlier attempt's never.
				for (const each of contexts) expectUntold(each, sql, scope);
				if (fault === "fails") throw new ChannelError("GMAIL_FAILED");
				return fault && Promise.reject(new ChannelError("GMAIL_FAILED"));
			},
		}));
		for (fault of ["ignores the approval", "fails", "goes on later"] as const) {
			const error: unknown = await accept().catch((reason: unknown) => reason);
			expect(error).toBeInstanceOf(Error);
			expectQuiet(inspect(error, { depth: null, showHidden: true }));
			expect(await refusalOf(Promise.reject(error))).toEqual(UNAVAILABLE);
			expectNotConnected(f, id);
		}
		fault = undefined;
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(count(f, "accounts")).toBe(1);
	});

	it("counts as accepted when the channel fails after its commit", async () => {
		const { f, account, id, accept } = await signedIn(({ write }) => ({
			write(work) {
				write(work);
				throw new ChannelError("GMAIL_FAILED");
			},
		}));
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(f.account(account.id)).toEqual(account);
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		expect(await refusalOf(accept())).toEqual(SPENT);
	});

	it.each([
		["the approval's time runs out", "mono", 120_001, SPENT],
		["the sign-in's time runs out", "wall", 60_001, STALE],
		["the clock is set back", "wall", -1, SPENT],
	] as const)("refuses when %s while the channel writes", async (_name, clock, ms, expected) => {
		const { f, id, accept } = await signedIn(({ connect, signIn }) => {
			signIn.expiresAt -= 540_000;
			return {
				complete(scope, context) {
					connect.complete(scope, context);
					f.time[clock] += ms;
				},
			};
		});
		expect(await refusalOf(accept())).toEqual(expected);
		expectNotConnected(f, id);
	});

	it("lets no approval outlive its sign-in", async () => {
		const { f, signIn, service, request, id, review, accept } = await signedIn(({ signIn }) => {
			signIn.expiresAt -= 540_000;
			return {};
		});
		expect(review).toMatchObject({ expiresAt: signIn.expiresAt, remainingMs: 60_000 });
		f.time.wall += 60_001;
		expectStale(f, service, id);
		expect(await refusalOf(accept())).toEqual(STALE);
		expect(refusal(() => service.open(f.device.peer, request))).toEqual(STALE);
		expectNotConnected(f, id);
	});

	it("connects nothing with a wrong PIN, another challenge's signature or an older challenge", async () => {
		const { f, service, id, challenge, accept } = await signedIn();
		expect(await refusalOf(accept("000000"))).toEqual(refused("PIN_REFUSED", "PIN_INVALID"));
		expect(await refusalOf(accept())).toEqual(SPENT);
		const next = (pin?: string) =>
			envelope(service.challenge(f.device.peer, { kind: "admin.v1", id }), f.device, pin);
		const send = (signed: SignedEnvelope) => service.accept(f.device.peer, "admin.v1", signed);
		const { signature } = envelope(challenge, f.device);
		// Without the device's signature no PIN is tried.
		const forged = { ...next("000000"), signature };
		expect(await refusalOf(send(forged))).toEqual(refused("SIGNATURE_INVALID"));
		const [older, newest] = [next(), next()];
		expect(await refusalOf(send(older))).toEqual(SPENT);
		expectNotConnected(f, id);
		await send(newest);
		expect(count(f, "accounts")).toBe(1);
		for (const code of ["pin_refused", "signature_invalid"])
			expect(f.auditLog()).toContain(`challenge.refused.${code}`);
	});

	it("refuses when the PIN is locked between its check and the commit", async () => {
		let lock = false;
		const { f, id, accept } = await signedIn(({ connect, write }) => ({
			review(peer, accountId) {
				if (lock)
					write((_, sql) => sql.run("UPDATE main.approval_pins SET locked_until=4102444800000"));
				return connect.review(peer, accountId);
			},
		}));
		lock = true;
		expect(await refusalOf(accept())).toEqual(refused("PIN_REFUSED", "PIN_INVALID"));
		expectNotConnected(f, id);
	});

	it("keeps a sign-in and its approval to the device that started them", async () => {
		const { f, prepared, service, request, id, challenge, accept } = await signedIn(
			undefined,
			secondDevice,
		);
		const other = prepared as TestDevice;
		for (const work of [
			() => service.open(other.peer, request),
			() => service.review(other.peer, id),
			() => service.challenge(other.peer, { kind: "admin.v1", id }),
		])
			expect(refusal(work)).toEqual(NOT_FOUND);
		for (const signer of [other, f.device])
			expect(
				await refusalOf(service.accept(other.peer, "admin.v1", envelope(challenge, signer))),
			).toEqual(SPENT);
		expectNotConnected(f, id);
		expect(await accept()).toEqual({ kind: "admin.v1", id });
	});

	it("refuses a device that is revoked while its PIN is checked", async () => {
		const { f, id, accept } = await signedIn(undefined, secondDevice);
		const work = refusalOf(accept());
		const { store, devices } = f.session;
		store.write((tx) => devices.revoke(tx, native.idOf(f.device), { kind: "cli" }));
		expect(await work).toEqual(refused("DEVICE_REFUSED", "FORBIDDEN"));
		expect(f.auditLog()).toContain("challenge.refused.device_refused");
		expectNotConnected(f, id);
	});

	it.each(["closes", "is replaced"])(
		"connects nothing when the service %s while the PIN is checked",
		async (change) => {
			const { f, service, id, accept } = await signedIn();
			let settled = false;
			const work = refusalOf(accept()).finally(() => {
				settled = true;
			});
			if (change === "closes") {
				await service.close();
				expect(settled).toBe(true);
			} else f.create();
			expect(await work).toEqual(UNAVAILABLE);
			expectNotConnected(f, id);
		},
	);
});

describe("disconnecting an account", () => {
	it("takes back what waits to be sent together with the approval, then deletes", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const service = f.create({ disconnect: () => disconnect, proposals: f.providers });
		const outbox = f.propose();
		const send = { kind: "approval.send.v1", id: outbox, flagsAcked: [] } as const;
		const asked = service.challenge(f.device.peer, send);
		await service.accept(f.device.peer, send.kind, envelope(asked, f.device));
		expect(f.outbox(outbox).state).toBe("APPROVED");
		const accountId = f.outbox(outbox).snapshot.account;
		const { alias, createdAt } = f.account(accountId);
		const { id, review, accept } = approval(f, service, disconnecting(accountId));
		expect(review.subject).toMatchObject({ account: accountId, alias, createdAt });
		const { promise, resolve } = Promise.withResolvers<void>();
		purge.hold.run = promise;

		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(f.account(accountId).status).toBe("disconnecting");
		expect(f.outbox(outbox).state).toBe("CANCELLED");
		expect(f.auditLog()).not.toContain("outbox.damaged");
		expect(row(f, id)?.consumed_at).toBe(f.time.wall);
		expect(f.auditLog()).toContain("admin.account_disconnect.approved");
		resolve();
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
		expect(refusal(() => service.open(f.device.peer, disconnecting(accountId)))).toEqual(NOT_FOUND);
	});

	it.each([
		["text", "payload='{}'"],
		["tag", `mac='${"0".repeat(64)}'`],
		["state", "state='SCHEDULED'"],
	])("isn't held up by a waiting message with a changed %s", async (_name, change) => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const service = f.create({ disconnect: () => disconnect });
		const [mine = "", other = ""] = [f.propose(), f.propose()];
		const accountId = f.outbox(mine).snapshot.account;
		f.session.store.write((tx) => tx.run(`UPDATE main.outbox SET ${change}`));
		const [before, others] = [message(f, mine), message(f, other)];
		const { id, accept } = approval(f, service, disconnecting(accountId));
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(message(f, mine)).toEqual({ ...before, state: "CANCELLED" });
		expect(message(f, other)).toEqual(others);
		const log = f.auditLog().split("\n");
		for (const action of ["outbox.damaged", "outbox.cancelled"])
			expect(
				log.filter((line) => line.includes(`"${action}"`)),
				action,
			).toEqual([expect.stringContaining(mine)]);
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
	});

	it("goes through with the end of a damaged message, or neither of them", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const waiting = f.propose();
		const accountId = f.outbox(waiting).snapshot.account;
		f.session.store.write((tx) => tx.run("UPDATE main.outbox SET payload='{}'"));
		const files: string[] = [];
		let before: unknown;
		const write: AccountDisconnectPort["write"] = (work) => {
			before = contents(f);
			return disconnect.write((scope, sql) => {
				const done = work(scope, sql);
				// What stays on the disk of a hub that is killed at this moment.
				const copy = path.join(f.files.scratch(), "draftyak.db");
				for (const suffix of ["", "-wal"])
					copyFileSync(`${f.files.database}${suffix}`, `${copy}${suffix}`);
				files.push(copy);
				return done;
			});
		};
		const service = f.create({ disconnect: () => ({ ...disconnect, write }) });
		const { id, accept } = approval(f, service, disconnecting(accountId));
		change(
			f,
			`CREATE TRIGGER dytest_fault BEFORE INSERT ON audit_events
 WHEN NEW.action='admin.account_disconnect.approved' BEGIN SELECT RAISE(ABORT,'DYTEST'); END`,
		);
		expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
		expect(files).toEqual([]);
		expect(contents(f)).toEqual(before);
		change(f, "DROP TRIGGER dytest_fault");

		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(files).toHaveLength(1);
		expect(contents(f, files[0])).toEqual(before);
		expect(message(f, waiting)).toMatchObject({ state: "CANCELLED" });
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
	});

	it("is refused while the account has a message that nothing can end", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		let before: unknown;
		const write: AccountDisconnectPort["write"] = (work) => {
			before = contents(f);
			return disconnect.write(work);
		};
		const service = f.create({ disconnect: () => ({ ...disconnect, write }) });
		const waiting = f.propose();
		const accountId = f.outbox(waiting).snapshot.account;
		const { id, accept } = approval(f, service, disconnecting(accountId));
		for (const [fault, repair] of [
			[
				"PRAGMA ignore_check_constraints=ON;UPDATE outbox SET state='DYTEST'",
				"UPDATE outbox SET state='PENDING_APPROVAL'",
			],
			[
				`CREATE TRIGGER dytest_fault AFTER UPDATE ON outbox WHEN NEW.state='CANCELLED'
 BEGIN UPDATE outbox SET state='APPROVED' WHERE id=NEW.id; END`,
				"DROP TRIGGER dytest_fault",
			],
		] as const) {
			change(f, fault);
			expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
			expect(contents(f)).toEqual(before);
			change(f, repair);
		}
		expect(f.account(accountId).status).toBe("active");
		expect(purge.steps).toEqual([]);
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		expect(f.outbox(waiting).state).toBe("CANCELLED");
	});

	it("changes nothing when the channel leaves the account, or fails", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const waiting = f.outbox(f.propose());
		const faults: [string, Partial<AccountDisconnectPort>][] = [
			[waiting.snapshot.account, { beginInTransaction: () => {} }],
			[f.createAccount(), { write: () => undefined as never }],
			[
				f.createAccount(),
				{
					write: (work) =>
						disconnect.write((scope, sql) => {
							work(scope, sql);
							throw new ChannelError("GMAIL_DISCONNECT_REFUSED");
						}),
				},
			],
			[f.createAccount(), { write: (work) => takenBack(disconnect, work) }],
			[
				f.createAccount(),
				{
					beginInTransaction: async (scope, account) =>
						disconnect.beginInTransaction(scope, account),
				},
			],
			[
				f.createAccount(),
				{
					beginInTransaction(scope, account) {
						disconnect.beginInTransaction(scope, account);
						throw new ChannelError("GMAIL_DISCONNECT_REFUSED");
					},
				},
			],
		];
		for (const [accountId, fault] of faults) {
			const service = f.create({ disconnect: () => ({ ...disconnect, ...fault }) });
			const { id, accept } = approval(f, service, disconnecting(accountId));
			expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
			expect(f.account(accountId).status).toBe("active");
			expect(row(f, id)?.consumed_at).toBeNull();
		}
		expect(f.outbox(waiting.id).state).toBe("PENDING_APPROVAL");
		expect(purge.steps).toEqual([]);
	});

	it("lets one of two devices that approve at once disconnect it, and the other not", async () => {
		const f = await setup();
		const other = await secondDevice(f);
		const { disconnect, purge } = channel(f);
		const { promise, resolve } = Promise.withResolvers<void>();
		purge.hold.run = promise;
		const service = f.create({ disconnect: () => disconnect });
		const accountId = f.createAccount();
		const windows = [f.device, other].map((device) =>
			approval(f, service, disconnecting(accountId), device),
		);
		const answers = await Promise.all(
			windows.map(({ accept }) => accept().catch((reason: unknown) => reason)),
		);
		const lost = answers.filter((answer) => answer instanceof Error);
		expect(lost).toHaveLength(1);
		expect(await refusalOf(Promise.reject(lost[0]))).toEqual(STALE);
		const spent = windows.map(({ id }) => row(f, id)?.consumed_at ?? null);
		expect(spent.filter((at) => at === null)).toHaveLength(1);
		resolve();
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
	});

	it("doesn't disconnect an account twice, or one that changed since the review", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		purge.hold.run = new Promise(() => {});
		const service = f.create({ disconnect: () => disconnect });
		const accountId = f.createAccount();
		const early = approval(f, service, disconnecting(accountId));
		f.rename(accountId, "dytest-renamed");
		expectStale(f, service, early.id);
		expect(await refusalOf(early.accept())).toEqual(STALE);
		expect(f.account(accountId).status).toBe("active");
		const second = approval(f, service, disconnecting(accountId));
		await approval(f, service, disconnecting(accountId)).accept();
		expectStale(f, service, second.id);
		expect(await refusalOf(second.accept())).toEqual(STALE);
		expect(refusal(() => service.open(f.device.peer, disconnecting(accountId)))).toEqual(STALE);
		expect(purge.steps).toEqual([`run ${accountId}`]);
	});

	it.each([
		["saved", true],
		["taken back", false],
	] as const)(
		"when nobody can say what became of the approval, deletes only if it was saved (%s)",
		async (_name, saved) => {
			const f = await setup();
			const { disconnect, purge } = channel(f);
			let busy: Promise<unknown> | undefined;
			const clock: TimerClock = {
				...f.clock,
				async after(ms) {
					checkWait(ms);
					await busy;
				},
			};
			const accountId = f.createAccount();
			const write: AccountDisconnectPort["write"] = (work) => {
				const done = saved ? disconnect.write(work) : takenBack(disconnect, work);
				// Until this has ended, nobody can read the store.
				busy = f.session.store.migrate("core");
				return done;
			};
			const service = createPendingAdminService(
				createNativeApprovalsHandle(f.session, f.key, clock, {
					disconnect: () => ({ ...disconnect, write }),
				}),
			);
			const { id, accept } = approval(f, service, disconnecting(accountId));
			expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
			await busy;
			if (saved)
				await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
			await service.close();
			if (saved) return;
			expect(purge.steps).toEqual([]);
			expect(f.account(accountId).status).toBe("active");
			expect(row(f, id)?.consumed_at).toBeNull();
		},
	);

	it("runs one deletion when an approval that was taken back is repeated, and starts it at once", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const clock = new FakeClock(f.time.wall, f.time.mono);
		const accountId = f.createAccount();
		let busy: Promise<unknown> | undefined;
		const lock = (): void => {
			// Until this has ended, nobody can read the store.
			busy = f.session.store.migrate("core");
		};
		const write: AccountDisconnectPort["write"] = (work) => {
			if (busy) return disconnect.write(work);
			const done = takenBack(disconnect, work);
			lock();
			return done;
		};
		const run = vi.fn(disconnect.run).mockRejectedValueOnce(new ChannelError("GMAIL_PURGE_FAILED"));
		const service = createPendingAdminService(
			createNativeApprovalsHandle(f.session, f.key, clock, {
				disconnect: () => ({ ...disconnect, write, run }),
			}),
		);
		const waits = () => clock.pending().map(({ ms }) => ms);
		const { id, accept } = approval(f, service, disconnecting(accountId));
		expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
		await busy;
		// The first deletion can't read the store either, twice, and rests for longer each time.
		expect(waits()).toEqual([15_000]);
		lock();
		clock.elapse();
		await busy;
		expect(waits()).toEqual([15_000]);
		clock.elapse();
		await settle();
		expect(waits()).toEqual([15_000]);
		expect(run).not.toHaveBeenCalled();

		const { promise, resolve } = Promise.withResolvers<void>();
		purge.hold.run = promise;
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		await expect.poll(() => run.mock.calls).toHaveLength(1);
		await settle();
		// This try failed, so the next one comes after the first pause again.
		for (const wait of clock.pending()) clock.elapse(wait);
		await settle();
		expect(purge.steps).toEqual([`run ${accountId}`]);
		expect(waits()).toEqual([]);
		resolve();
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
		await service.close();
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("deletes after a repeated approval, also when the first deletion found nothing and ended", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const clock = new FakeClock(f.time.wall, f.time.mono);
		const accountId = f.createAccount();
		let busy: Promise<unknown> | undefined;
		const write: AccountDisconnectPort["write"] = (work) => {
			if (busy) return disconnect.write(work);
			const done = takenBack(disconnect, work);
			// Until this has ended, nobody can read the store.
			busy = f.session.store.migrate("core");
			return done;
		};
		const service = createPendingAdminService(
			createNativeApprovalsHandle(f.session, f.key, clock, {
				disconnect: () => ({ ...disconnect, write }),
			}),
		);
		const { id, accept } = approval(f, service, disconnecting(accountId));
		expect(await refusalOf(accept())).toEqual(UNAVAILABLE);
		await busy;
		expect(clock.pending().map(({ ms }) => ms)).toEqual([15_000]);
		clock.elapse();
		await settle();
		expect(clock.pending()).toEqual([]);
		expect(purge.steps).toEqual([]);

		expect(await accept()).toEqual({ kind: "admin.v1", id });
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
		await service.close();
	});

	it("lets the hub close when a deletion goes on after it was told to stop", async () => {
		const f = await setup();
		const { disconnect } = channel(f);
		const waits: number[] = [];
		const clock: TimerClock = {
			...f.clock,
			async after(ms) {
				waits.push(checkWait(ms));
			},
		};
		const run = vi.fn<AccountDisconnectPort["run"]>(() => new Promise(() => {}));
		const service = createPendingAdminService(
			createNativeApprovalsHandle(f.session, f.key, clock, {
				disconnect: () => ({ ...disconnect, run }),
			}),
		);
		await approval(f, service, disconnecting(f.createAccount())).accept();
		await expect.poll(() => run.mock.calls).toHaveLength(1);
		expect(waits).toEqual([]);
		await service.close();
		expect(run.mock.calls[0]?.[1].aborted).toBe(true);
		expect(waits).toEqual([5_000]);
	});

	it("deletes at once when the channel fails after its commit", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const service = f.create({
			disconnect: () => ({
				...disconnect,
				write(work) {
					disconnect.write(work);
					throw new ChannelError("GMAIL_FAILED");
				},
			}),
		});
		const accountId = f.createAccount();
		const { id, accept } = approval(f, service, disconnecting(accountId));
		expect(await accept()).toEqual({ kind: "admin.v1", id });
		await expect.poll(() => purge.steps).toEqual([`run ${accountId}`, `gone ${accountId}`]);
	});

	it("tries a deletion again after ever longer pauses, and records once that it failed", async () => {
		const f = await setup();
		const { disconnect } = channel(f);
		const pauses: number[] = [];
		let pause = 0;
		const clock: TimerClock = {
			...f.clock,
			async after(ms) {
				pause += checkWait(ms);
			},
		};
		const run: AccountDisconnectPort["run"] = async (accountId, signal) => {
			pauses.push(pause / 1_000);
			pause = 0;
			if (pauses.length < 12) throw new ChannelError("GMAIL_PURGE_FAILED");
			await disconnect.run(accountId, signal);
		};
		const service = createPendingAdminService(
			createNativeApprovalsHandle(f.session, f.key, clock, {
				disconnect: () => ({ ...disconnect, run }),
			}),
		);
		const accountId = f.createAccount();
		await approval(f, service, disconnecting(accountId)).accept();
		const open = () => refusal(() => service.open(f.device.peer, disconnecting(accountId)));
		await expect.poll(open).toEqual(NOT_FOUND);
		await service.close();
		expect(pauses).toEqual([0, 15, 30, 60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
		expect(f.auditLog().split("account.purge_failed")).toHaveLength(2);
	});

	it("deletes each account by itself, and goes on when the hub starts again", async () => {
		const f = await setup();
		const { disconnect, purge } = channel(f);
		const service = f.create({ disconnect: () => disconnect });
		const [first, second] = [f.createAccount(), f.createAccount()];
		const never = new Promise(() => {});
		purge.hold.gone = never;
		await approval(f, service, disconnecting(first)).accept();
		await expect.poll(() => purge.steps).toEqual([`run ${first}`, `gone ${first}`]);
		purge.hold.run = never;
		await approval(f, service, disconnecting(second)).accept();
		await expect.poll(() => purge.steps.slice(2)).toEqual([`run ${second}`]);
		await service.close();
		// The first account's own record is gone by now, the second one's isn't.
		expect(purge.steps.slice(3).sort()).toEqual([`stopped ${first}`, `stopped ${second}`].sort());
		await f.retire();

		const key = f.files.key();
		const session = await f.files.open({ masterKey: key });
		sessions.splice(0, 1, session);
		const again = channel({ ...f, session, key });
		const run: AccountDisconnectPort["run"] = async (accountId, signal) => {
			await again.disconnect.run(accountId, signal);
			if (accountId === first) throw new ChannelError("GMAIL_PURGE_INCOMPLETE");
		};
		const ports = { disconnect: () => ({ ...again.disconnect, run }) };
		const restarted = createPendingAdminService(
			createNativeApprovalsHandle(session, key, f.clock, ports),
		);
		await expect
			.poll(() => [...again.purge.steps].sort())
			.toEqual([first, second].flatMap((id) => [`run ${id}`, `gone ${id}`]).sort());
		// Also in the pause before the first one is tried again.
		await restarted.close();
	});
});

describe("a kind without a channel", () => {
	it("is refused with the fixed code and leaves no trace", async () => {
		const f = await setup();
		const { account, connect, disconnect } = channel(f);
		const before = f.auditLog();
		const open = (ports: NativeApprovalPorts, request: OperationRequest) =>
			refusal(() => f.create(ports).open(f.device.peer, request));
		const unavailable = refused("KIND_UNAVAILABLE", "INVALID_REQUEST");
		expect(open({ disconnect: () => disconnect }, connecting(account.id))).toEqual(unavailable);
		expect(open({ connect: () => connect }, disconnecting(account.id))).toEqual(unavailable);
		const unknown = { connect: () => undefined, disconnect: () => undefined };
		for (const request of [connecting(account.id), disconnecting(account.id)])
			expect(open(unknown, request)).toEqual(NOT_FOUND);
		expect(count(f, "pending_admin_operations")).toBe(0);
		expect(f.auditLog()).toBe(before);
	});
});
