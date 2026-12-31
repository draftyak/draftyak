import type { Account } from "@draftyak/protocol/entities/account";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeAccounts as Accounts } from "../../src/accounts/records.ts";
import type { CredentialVault as Vault } from "../../src/credentials/vault.ts";
import type { WorkDatabase as Database, WorkScope } from "../../src/jobs/database.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import type { PluginSendsEnd } from "../../src/outbox/void-triggers.ts";
import type { SqlReader, SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { envelope, issue, native, proposal } = await import("../identity/challenges-fixture.ts");
const {
	approvalRows,
	approve,
	approveOnce,
	claim,
	everything,
	heads,
	itemRow,
	look,
	manySends,
	refusal,
	resignItem,
	restart,
	setWall,
	version,
	withFault,
} = await import("./claim-fixture.ts");
const { approved, attemptOf, claimDuring, claimItem, credential, credentialOf, portFixture } =
	await import("./claim-port-fixture.ts");
const { NativeAccounts } = await import("../../src/accounts/records.ts");
const { CredentialRefreshError, CredentialVault } = await import("../../src/credentials/vault.ts");
const { EventLog } = await import("../../src/events/log.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { createSendClaims } = await import("../../src/outbox/claim.ts");
const { nativeTickPorts } = await import("../../src/outbox/native-tick.ts");
const { joinNativeOutboxTarget } = await import("../../src/outbox/propose.ts");
const { endNativeAccountSends, endNativePluginSends, OUTBOX_WITHDRAW_PAGE_SIZE } = await import(
	"../../src/outbox/void-triggers.ts"
);

type Item = Pick<ApprovedItem, "id" | "binding">;
/** The services that commit the causes, joined to the outbox as the hub joins them. */
interface Hub {
	readonly p: PortFixture;
	readonly database: Database;
	readonly accounts: Accounts;
	readonly vault: Vault;
	readonly plugins: PluginSendsEnd;
}
const opened: PortFixture[] = [];
afterEach(async () => {
	for (const p of opened.splice(0)) await p.close();
});
function join(p: PortFixture): Hub {
	const { f } = p,
		{ store, audit, key } = f.native,
		database = new WorkDatabase(store),
		now = () => f.time.wall,
		ends = endNativeAccountSends(f.target);
	return {
		p,
		database,
		accounts: new NativeAccounts(database, new EventLog(database, now), audit, now, ends),
		vault: new CredentialVault(store, audit, key, f.clock, undefined, ends),
		plugins: endNativePluginSends(f.target),
	};
}
async function setup(): Promise<Hub> {
	const p = await portFixture();
	opened.push(p);
	return join(p);
}
/** The same hub with new services, as after a restart. */
function restarted({ p }: Hub, providers?: Parameters<typeof restart>[1]): Hub {
	const { f, options } = p;
	Object.assign(f, restart(f, providers));
	const { target, verifier } = f;
	Object.assign(p, { port: createSendClaims({ ...options, target, verifier }) });
	return join(p);
}
/** Many items of one account that has a credential, and one of them, which is approved. */
async function many(
	hub: Hub,
	count: number,
): Promise<{ hub: Hub; ids: string[]; item: ApprovedItem }> {
	const { f } = hub.p,
		sends = manySends(f, count),
		ids = sends.ids.sort(),
		id = ids.at(-1) ?? "",
		next = restarted(hub, sends.providers);
	await approveOnce(f, id);
	const record = f.target.write((tx) => f.target.get(tx, id));
	if (!record || record.notBefore === null || record.deliverBy === null)
		throw new Error("DYTEST approved item missing");
	const { binding, notBefore, deliverBy } = record,
		input = { outboxId: id, version: version(f, id), accountGeneration: 1 };
	connect(next, { id, binding });
	setWall(f, notBefore);
	return {
		hub: next,
		ids,
		item: {
			id,
			kind: "now",
			binding,
			input,
			pendingVersion: 0,
			notBefore,
			deliverBy,
			approvals: [],
		},
	};
}

const CANCELLED = ["CANCELLED", null] as const;
const voided = (reason: string) => ["NEEDS_REAPPROVAL", reason] as const;
interface Trigger {
	readonly end: readonly [state: string, reason: string | null];
	/** Commits the cause as the service behind it does. */
	run(hub: Hub, scope: WorkScope, item: Item): unknown;
}
const account =
	(change: Partial<Pick<Account, "mode" | "status" | "deletionDeadline">>) =>
	({ accounts, p }: Hub, scope: WorkScope, { binding }: Item): unknown => {
		const now = accounts.get(scope, native.owner(p.f.native), binding.accountId);
		if (!now) throw new Error("DYTEST account missing");
		return accounts.replace(scope, { ...now.account, ...change }, now.generation);
	};
const referenceOf = ({ vault }: Hub, tx: SqlTransaction, item: Item): string =>
	vault.describeBindingInTransaction(tx, credentialOf(item as ApprovedItem)).reference;
const invalidated =
	(how: "revoke" | "disconnect" | "delete") =>
	(hub: Hub, { sql }: WorkScope, item: Item): void =>
		hub.vault.invalidateInTransaction(
			sql,
			referenceOf(hub, sql, item),
			credentialOf(item as ApprovedItem),
			how,
		);
const pluginOf = (db: SqlReader, { binding }: Item): string => {
	const plugin = db.get<{ id: string }>(
		"SELECT plugin_instance_id AS id FROM main.accounts WHERE id=?",
		[binding.accountId],
	);
	if (!plugin) throw new Error("DYTEST account missing");
	return plugin.id;
};
const switchOff = ({ plugins, p }: Hub, item: Item): void =>
	plugins.switchedOff({ pluginInstanceId: p.f.native.store.read((db) => pluginOf(db, item)) });
const lost = voided("credential_lost");
/** Every cause that ends an account's unsent items in its own write. */
const triggers = {
	"the account turns read-only": { end: CANCELLED, run: account({ mode: "read_only" }) },
	"the account is being disconnected": {
		end: CANCELLED,
		run: account({ status: "disconnecting" }),
	},
	"the account's sign-in is lost": {
		end: lost,
		run: account({ status: "credential_lost", deletionDeadline: 4_000_000_000_000 }),
	},
	"the credential is revoked": { end: lost, run: invalidated("revoke") },
	"the credential is disconnected": { end: lost, run: invalidated("disconnect") },
	"the credential is deleted": { end: lost, run: invalidated("delete") },
	"the credential is purged": {
		end: lost,
		run: (hub, { sql }, item) =>
			hub.vault.purgeInTransaction(
				sql,
				referenceOf(hub, sql, item),
				credentialOf(item as ApprovedItem),
			),
	},
	"all of the account's credentials are purged": {
		end: lost,
		run: ({ vault }, { sql }, { binding }) =>
			vault.purgeOwnerInTransaction(sql, { ownerKind: "account", ownerId: binding.accountId }),
	},
	"the plugin answers with another surface": {
		end: voided("plugin_quarantined"),
		run: ({ plugins }, { sql }, item) => plugins.surfaceReplaced(sql, pluginOf(sql, item)),
	},
} satisfies Readonly<Record<string, Trigger>>;
const named = Object.entries<Trigger>(triggers);
const commit = (hub: Hub, trigger: Trigger, item: Item): void => {
	hub.database.write((scope) => void trigger.run(hub, scope, item));
};
type Step = (hub: Hub, item: Item) => unknown;
/** Every cause with its own write, and the switch-off, which ends the items right after its own. */
const causes: [name: string, end: Trigger["end"], run: Step][] = [
	...named.map(([name, trigger]): (typeof causes)[number] => [
		name,
		trigger.end,
		(hub, item) => commit(hub, trigger, item),
	]),
	["the plugin is switched off", voided("plugin_quarantined"), switchOff],
];
/** A refresh that the provider answers like this. */
const refreshed = async (hub: Hub, item: Item, failure: () => Error): Promise<void> => {
	const { vault, p } = hub,
		owner = credentialOf(item as ApprovedItem),
		reference = p.f.native.store.write((tx) => {
			const found = referenceOf(hub, tx, item);
			vault.replaceInTransaction(tx, found, owner, {
				kind: "gmail-oauth",
				accessToken: "DYTEST-old",
				refreshToken: "DYTEST-refresh",
				expiresAt: p.f.time.wall - 1,
			});
			return found;
		});
	await expect(
		vault.withCredential(
			reference,
			owner,
			{
				requestClass: "read",
				refresh: async () => {
					throw failure();
				},
			},
			() => undefined,
		),
	).rejects.toThrow("Credential unavailable");
};
/** Puts a new credential in place of the one that can't be used any more. */
const signIn = ({ vault, p }: Hub, item: Item): void =>
	p.f.native.store.write((tx) => {
		const row = tx.get<{ id: string }>("SELECT id FROM main.credentials WHERE owner_id=?", [
			item.binding.accountId,
		]);
		if (!row) throw new Error("DYTEST credential missing");
		vault.replaceInTransaction(
			tx,
			row.id,
			credentialOf(item as ApprovedItem),
			credential(item.binding.channel),
		);
	});

const openStates = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RETRY_WAIT"] as const;
const later = ({ p: { f } }: Hub): void => setWall(f, f.time.wall + 1_000);
const connect = ({ p: { f, options } }: Hub, item: Item): void => {
	f.native.store.write((tx) =>
		options.vault.createInTransaction(
			tx,
			credentialOf(item as ApprovedItem),
			credential(item.binding.channel),
		),
	);
};
/** One item in this state, in an account of its own that has a credential. */
async function open(
	hub: Hub,
	state: (typeof openStates)[number],
	options: Parameters<typeof proposal>[1] = {},
): Promise<Item> {
	const { f } = hub.p;
	let item: Item;
	if (state === "PENDING_APPROVAL") {
		item = proposal(f, { ...options, requiredApprovals: 2 });
		later(hub);
		await approveOnce(f, item.id);
	} else {
		const given = await approve(f, state === "SCHEDULED" ? "at" : "now", options);
		if (state === "RETRY_WAIT") {
			claim(f, given.input);
			// Nothing retries yet, so only a rewritten row can be in this state.
			resignItem(f, given.id, (payload) => Object.assign(payload, { state }));
		}
		item = given;
	}
	connect(hub, item);
	return item;
}
/** What the work did, as seen inside its write, which is then undone. */
function undone<T>({ database }: Hub, work: (scope: WorkScope) => T): T {
	const seen: T[] = [];
	expect(() =>
		database.write((scope) => {
			seen.push(work(scope));
			throw new Error("DYTEST undo");
		}),
	).toThrow("DYTEST undo");
	return seen[0] as T;
}
const stateOf = ({ p: { f } }: Hub, id: string): unknown[] => {
	const { state, payload } = itemRow(f, id);
	return [state, (JSON.parse(String(payload)) as { stateReason: unknown }).stateReason];
};
/** Everything that belongs to the item, whatever happens to its account. */
const kept = ({ p: { f } }: Hub, { id, binding }: Item): unknown =>
	f.native.store.read((db) => [
		db.all("SELECT * FROM main.outbox WHERE id=?", [id]),
		db.all("SELECT * FROM main.approvals WHERE outbox_id=?", [id]),
		db.all("SELECT * FROM main.native_drafts WHERE id=?", [binding.draftId]),
		db.all("SELECT * FROM main.native_draft_locks WHERE outbox_id=?", [id]),
	]);
const damage = ({ p: { f } }: Hub, table: string, column: string, id: string): void => {
	const { changes } = f.native.store.write((tx) =>
		tx.run(`UPDATE main.${table} SET mac=? WHERE ${column}=?`, ["0".repeat(64), id]),
	);
	if (changes !== 1) throw new Error("DYTEST nothing damaged");
};
/** What the log says about the item since then, and which accounts the events name. */
const told = ({ p: { f } }: Hub, id: string, from: ReturnType<typeof heads>) =>
	f.native.store.read((db) => ({
		log: db
			.all<{ action: string }>(
				"SELECT action FROM main.audit_events WHERE seq>? AND refs=? ORDER BY seq",
				[from.audit, canonicalize({ outbox: id })],
			)
			.map(({ action }) => action),
		events: db
			.all<{ id: string }>(
				"SELECT account_id AS id FROM main.events WHERE seq>? AND kind='outbox.changed' AND ids=?",
				[from.events, canonicalize([id])],
			)
			.map((event) => event.id),
	}));
const refusedState = { kind: "refused", reason: "state" };
const sweep = ({ p: { f } }: Hub) => nativeTickPorts(f.target, f.clock).pending;

describe.each(openStates)("an item in %s", (state) => {
	it("ends with every cause and in the same write, or not at all", async () => {
		const hub = await setup(),
			{ f } = hub.p,
			item = await open(hub, state),
			other = await open(hub, state),
			used = state === "RETRY_WAIT",
			[given] = approvalRows(f, item.id),
			record = f.target.write((tx) => f.target.get(tx, item.id));
		later(hub);
		const before = everything(f),
			from = heads(f),
			at = f.time.wall,
			own = /^(?:approval|draft|outbox)\./;
		for (const [name, trigger] of named) {
			const [ending, reason] = trigger.end,
				seen = undone(hub, (scope) => {
					trigger.run(hub, scope, item);
					return joinNativeOutboxTarget(f.target, scope.sql, (tx) => look(f, tx, item, from));
				}),
				{ audit, events } = seen as {
					audit: { action: string }[];
					events: { kind: string }[];
				};
			expect(
				{
					...seen,
					audit: audit.filter(({ action }) => own.test(action)),
					events: events.filter(({ kind }) => kind === "outbox.changed"),
				},
				name,
			).toEqual({
				item: { ...record, state: ending, stateReason: reason, updatedAt: at },
				draft: { state: "open", lockId: null },
				lock: used ? "consumed" : "released",
				approvals: used
					? [{ consumed_at: given?.consumed_at, voided_at: null, void_reason: null }]
					: [{ consumed_at: null, voided_at: at, void_reason: reason ?? "policy" }],
				audit: (used
					? ["draft.returned"]
					: ["approval.lapsed", "draft.freeze_released", "draft.unlocked"]
				)
					.concat(reason === null ? "outbox.cancelled" : "outbox.voided")
					.map((action) => ({ action, at, actor_kind: "hub" })),
				events: [
					{
						account_id: item.binding.accountId,
						kind: "outbox.changed",
						ids: canonicalize([item.id]),
					},
				],
			});
			expect(everything(f), name).toEqual(before);
			// A step of the ending that fails takes the cause back as well.
			withFault(f, "UPDATE ON outbox", () =>
				expect(() => commit(hub, trigger, item), name).toThrow(),
			);
			expect(everything(f), name).toEqual(before);
		}
		const untouched = kept(hub, other);
		switchOff(hub, item);
		expect(stateOf(hub, item.id)).toEqual(voided("plugin_quarantined"));
		expect(kept(hub, other)).toEqual(untouched);
		f.native.store.read((db) => f.native.audit.verify(db));
	});

	it("ends when the provider refuses to refresh its credential for good, and only then", async () => {
		const hub = await setup(),
			item = await open(hub, state),
			before = kept(hub, item);
		for (const failure of [
			new CredentialRefreshError("temporary"),
			new Error("DYTEST network"),
		] as const) {
			await refreshed(hub, item, () => failure);
			expect(kept(hub, item)).toEqual(before);
			// The sweep leaves the item alone too, also while the refresh isn't over.
			expect(sweep(hub).page(null).ids).toEqual([]);
			if (failure instanceof CredentialRefreshError) continue;
			// What an unknown failure left behind needs a new sign-in, which replaces it.
			signIn(hub, item);
		}
		expect(kept(hub, item)).toEqual(before);
		await refreshed(hub, item, () => new CredentialRefreshError("invalid_grant"));
		expect(stateOf(hub, item.id)).toEqual(lost);
		expect(hub.p.f.revisions.current(item.binding)).toMatchObject({
			draft: { state: "open" },
			lockId: null,
		});
	});
});

describe("a claim", () => {
	it("and each cause have exactly one winner", { timeout: 120_000 }, async () => {
		const hub = await setup(),
			{ p } = hub;
		for (const [name, end, run] of causes) {
			const loses = await approved(p, "at", "email");
			expect(await claimDuring(p, loses, () => run(hub, loses)), name).toEqual(refusedState);
			expect(stateOf(hub, loses.id), name).toEqual(end);
			expect(attemptOf(p, loses.id), name).toBeUndefined();

			const wins = await approved(p, "at", "email");
			expect(await claimItem(p, wins), name).toMatchObject({ kind: "claimed" });
			const before = kept(hub, wins);
			run(hub, wins);
			expect(kept(hub, wins), name).toEqual(before);
			expect(attemptOf(p, wins.id)?.state, name).toBe("ISSUED");
		}
	});

	it("never gets an ended item, nor its approval, even once the clock is set back", {
		timeout: 120_000,
	}, async () => {
		const hub = await setup(),
			{ p } = hub,
			{ f } = p;
		for (const [name, , run] of causes) {
			const start = f.time.wall,
				item = await approved(p, "at", "email"),
				pending = proposal(f, { requiredApprovals: 2 }),
				challenge = issue(f, pending.id);
			connect(hub, pending);
			run(hub, item);
			run(hub, pending);
			for (const wall of [f.time.wall, start]) {
				setWall(f, wall);
				expect(await claimItem(p, item), name).toEqual(refusedState);
				expect(refusal(f, item.input), name).toBe("STALE");
				expect(refusal(f, { ...item.input, version: version(f, item.id) }), name).toBe("STALE");
				expect(() => issue(f, pending.id), name).toThrow();
				await expect(
					f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge)),
					name,
				).rejects.toThrow();
			}
			setWall(f, item.notBefore + 1_000);
		}
	});
});

it("leaves an item alone that is under way, uncertain or finished, and all items in a pause", async () => {
	const hub = await setup(),
		{ f } = hub.p,
		item = await approve(f, "now"),
		waiting = await open(hub, "SCHEDULED");
	connect(hub, item);
	const before = kept(hub, waiting);
	hub.database.write((scope) => void account({ status: "paused" })(hub, scope, waiting));
	expect(kept(hub, waiting)).toEqual(before);
	claim(f, item.input);
	for (const state of [
		"SENDING",
		"UNKNOWN",
		"SENT",
		"FAILED",
		"NEEDS_REAPPROVAL",
		"CANCELLED",
		"REJECTED",
		"SUPERSEDED",
		"EXPIRED",
	]) {
		resignItem(f, item.id, (payload) =>
			Object.assign(payload, {
				state,
				stateReason: state === "NEEDS_REAPPROVAL" ? "not_found" : null,
			}),
		);
		const as = kept(hub, item);
		for (const [name, trigger] of named)
			expect(
				undone(hub, (scope) => {
					trigger.run(hub, scope, item);
					return scope.sql.all("SELECT * FROM main.outbox WHERE id=?", [item.id]);
				}),
				`${state} ${name}`,
			).toEqual((as as unknown[])[0]);
		switchOff(hub, item);
		expect(kept(hub, item), state).toEqual(as);
	}
});

type Row = Record<string, string | number | null>;
const inRow =
	(change: string) =>
	(tx: SqlTransaction, { id }: Item): { readonly changes: number } =>
		tx.run(`UPDATE main.outbox SET ${change} WHERE id=?`, [id]);
const inTag =
	(table: string, column: string) =>
	(tx: SqlTransaction, { id, binding }: Item): { readonly changes: number } =>
		tx.run(`UPDATE main.${table} SET mac=? WHERE ${column}=?`, [
			"0".repeat(64),
			table === "native_drafts" ? binding.draftId : id,
		]);
/** Each changes one stored part of an item, so that it can't be verified any more. */
const damages: Readonly<Record<string, ReturnType<typeof inRow>>> = {
	text: inRow("payload='DYTEST-altered{'"),
	tag: inTag("outbox", "id"),
	state: inRow("state='SCHEDULED'"),
	"place in the log": inRow("audit_seq=audit_seq+1"),
	"kind of schedule": inRow("schedule_kind='at'"),
	approval: inTag("approvals", "outbox_id"),
	"draft lock": inTag("native_draft_locks", "outbox_id"),
	draft: inTag("native_drafts", "id"),
};
/** Takes down what a claim reads of the item, to put it back byte for byte. */
function remember({ p: { f } }: Hub, { id, binding }: Item): () => void {
	const tables = [
			["outbox", "id", id],
			["native_draft_locks", "outbox_id", id],
			["native_drafts", "id", binding.draftId],
			["approvals", "outbox_id", id],
		] as const,
		rows = f.native.store.read((db) =>
			tables.map(([table, column, value]) => {
				const row = db.get<Row>(`SELECT * FROM main.${table} WHERE ${column}=?`, [value]);
				return { table, column, value, row: row ?? expect.unreachable("DYTEST row missing") };
			}),
		);
	return () =>
		f.native.store.write((tx) => {
			for (const { table, column, value, row } of rows) {
				const names = Object.keys(row);
				if (table !== "approvals") {
					tx.run(
						`UPDATE main.${table} SET ${names.map((it) => `${it}=?`).join(",")} WHERE ${column}=?`,
						[...Object.values(row), value],
					);
					continue;
				}
				// An approval that has ended can't change any more.
				tx.run("DELETE FROM main.approvals WHERE outbox_id=?", [value]);
				tx.run(
					`INSERT INTO main.approvals(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`,
					Object.values(row),
				);
			}
		});
}
/** The causes that can be over again, and what the owner does then. */
const regained: [name: string, lose: Step, regain: Step][] = [
	["its plugin is switched off", switchOff, () => {}],
	[
		"its plugin answers with another surface",
		(hub, item) => commit(hub, triggers["the plugin answers with another surface"], item),
		() => {},
	],
	[
		"its account's sign-in is lost",
		(hub, item) => refreshed(hub, item, () => new CredentialRefreshError("invalid_grant")),
		signIn,
	],
];

it.each(regained)(
	"ends a damaged item for good when %s, whichever part of it is damaged",
	{ timeout: 120_000 },
	async (_name, lose, regain) => {
		const hub = await setup(),
			{ p } = hub,
			{ f } = p,
			names = Object.keys(damages),
			mine: ApprovedItem[] = [],
			theirs: ApprovedItem[] = [],
			back: (() => void)[] = [];
		for (const how of Object.values(damages))
			for (const list of [mine, theirs]) {
				const item = await approved(p, "now", "email");
				list.push(item);
				back.push(remember(hub, item));
				expect(f.native.store.write((tx) => how(tx, item)).changes).toBe(1);
			}
		const others = theirs.map((item) => kept(hub, item));
		for (const [index, item] of mine.entries()) {
			const from = heads(f),
				name = names[index];
			expect((await claimItem(p, item)).kind, name).toBe("refused");
			await lose(hub, item);
			await regain(hub, item);
			expect(itemRow(f, item.id).state, name).toBe("CANCELLED");
			expect(told(hub, item.id, from), name).toEqual({
				log: ["outbox.damaged", "outbox.cancelled"],
				events: [item.binding.accountId],
			});
		}
		expect(theirs.map((item) => kept(hub, item))).toEqual(others);
		for (const putBack of back) putBack();
		for (const [index, item] of mine.entries()) {
			expect(await claimItem(p, item), names[index]).toEqual(refusedState);
			expect(attemptOf(p, item.id), names[index]).toBeUndefined();
		}
		// Without the cause, the same steps leave an item that goes out.
		for (const [index, item] of theirs.entries())
			expect(await claimItem(p, item), names[index]).toMatchObject({ kind: "claimed" });
		f.native.store.read((db) => f.native.audit.verify(db));
	},
);

it("ends the rest with their reason, and a damaged item for good", {
	timeout: 120_000,
}, async () => {
	let hub = await setup();
	const { f } = hub.p;
	for (const [table, column] of [
		["outbox", "id"],
		["approvals", "outbox_id"],
		["native_draft_locks", "outbox_id"],
		["native_drafts", "id"],
	] as const)
		for (const [name, end, run] of causes.filter(([cause]) =>
			[
				"the account turns read-only",
				"the credential is purged",
				"the plugin answers with another surface",
				"the plugin is switched off",
			].includes(cause),
		)) {
			const found = await many(hub, 3),
				{ ids, item } = found;
			hub = found.hub;
			damage(hub, table, column, table === "native_drafts" ? item.binding.draftId : item.id);
			const from = heads(f);
			expect(refusal(f, item.input), `${table} ${name}`).not.toBeUndefined();
			await run(hub, item);
			expect(
				ids.slice(0, 2).map((id) => stateOf(hub, id)),
				`${table} ${name}`,
			).toEqual([end, end]);
			expect(itemRow(f, item.id).state, `${table} ${name}`).toBe("CANCELLED");
			expect(told(hub, item.id, from), `${table} ${name}`).toEqual({
				log: ["outbox.damaged", "outbox.cancelled"],
				events: [item.binding.accountId],
			});
			expect(approvalRows(f, item.id), `${table} ${name}`).toMatchObject([
				{ void_reason: table === "approvals" ? null : "policy" },
			]);
			const ended = kept(hub, item);
			// The sweep has nothing left to report, and asking again changes nothing.
			expect(sweep(hub).page(null).ids, `${table} ${name}`).not.toContain(item.id);
			switchOff(hub, item);
			expect(kept(hub, item), `${table} ${name}`).toEqual(ended);
		}
});

it("ends a waiting retry for good whose used-up draft lock is damaged", async () => {
	const hub = await setup(),
		pluginInstanceId = newId(hub.p.f.time.wall),
		mine: Parameters<typeof proposal>[1] = {
			account: (value) => ({ ...value, pluginInstanceId }),
		},
		damaged = await open(hub, "RETRY_WAIT", mine),
		other = await open(hub, "RETRY_WAIT", mine);
	damage(hub, "native_draft_locks", "outbox_id", damaged.id);
	hub.plugins.switchedOff({ pluginInstanceId });
	expect(stateOf(hub, damaged.id)).toEqual(CANCELLED);
	expect(stateOf(hub, other.id)).toEqual(voided("plugin_quarantined"));
});

/** A claimed item whose send went on through these states. */
async function sending(hub: Hub, states: readonly SendAttemptState[]): Promise<ApprovedItem> {
	const { p } = hub,
		{ attempts } = p.options,
		item = await approved(p, "now", "email");
	expect(await claimItem(p, item)).toMatchObject({ kind: "claimed" });
	attempts.write((tx) => {
		for (const state of states)
			attempts.transition(
				tx,
				attempts.find(tx, "outbox_id", item.id) ?? expect.unreachable("DYTEST attempt missing"),
				state,
			);
	});
	return item;
}

describe("an item of which the log says that a send began", () => {
	it("becomes UNKNOWN if only its state was changed, or ends as unsent if nothing went out", {
		timeout: 120_000,
	}, async () => {
		const hub = await setup(),
			{ f } = hub.p;
		for (const [name, , run] of causes)
			for (const [states, ending, action] of [
				[["REDEEMED", "SENDING"], "UNKNOWN", "outbox.unknown"],
				[["REDEEMED", "SENDING", "FAILED"], "CANCELLED", "outbox.cancelled"],
			] as const) {
				const item = await sending(hub, states),
					putBack = remember(hub, item);
				f.native.store.write((tx) => damages.state?.(tx, item));
				const from = heads(f);
				await run(hub, item);
				expect(itemRow(f, item.id).state, name).toBe(ending);
				expect(told(hub, item.id, from), name).toEqual({
					log: ["outbox.damaged", action],
					events: [item.binding.accountId],
				});
				putBack();
				expect(() => f.target.write((tx) => f.target.get(tx, item.id)), name).toThrow();
			}
	});

	it("ends after the others of its draft, which has room for one that may have been sent", {
		timeout: 120_000,
	}, async () => {
		const hub = await setup(),
			{ f } = hub.p;
		for (const [name, , run] of causes)
			for (const apart of [-60_000, 60_000]) {
				const item = await sending(hub, ["REDEEMED", "SENDING"]),
					other = newId(f.time.wall + apart);
				f.native.store.write((tx) => {
					inRow("state='PENDING_APPROVAL'")(tx, item);
					tx.run(
						"INSERT INTO main.outbox SELECT ?,user_id,account_id,draft_id,'APPROVED',schedule_kind,payload,audit_seq,mac FROM main.outbox WHERE id=?",
						[other, item.id],
					);
				});
				await run(hub, item);
				expect(
					[item.id, other].map((id) => itemRow(f, id).state),
					name,
				).toEqual(["UNKNOWN", "CANCELLED"]);
			}
	});

	it("stays as it is while its row says so too, also with a changed tag", {
		timeout: 120_000,
	}, async () => {
		const hub = await setup();
		for (const [name, , run] of causes)
			for (const state of ["SENDING", "UNKNOWN"]) {
				const item = await sending(hub, ["REDEEMED", "SENDING"]);
				hub.p.f.native.store.write((tx) => {
					inRow(`state='${state}'`)(tx, item);
					damages.tag?.(tx, item);
				});
				const before = kept(hub, item);
				await run(hub, item);
				expect(kept(hub, item), `${state} ${name}`).toEqual(before);
			}
	});
});

it("isn't held up by an item whose id nobody knows, which stays as it is", async () => {
	const unknown = "DYTEST-DYTEST-DYTEST-DYTES";
	let hub = await setup();
	const { f } = hub.p;
	for (const [name, end, run] of causes) {
		const found = await many(hub, 3),
			{ ids, item } = found;
		hub = found.hub;
		f.native.store.write((tx) =>
			tx.run("UPDATE main.outbox SET id=? WHERE id=?", [unknown, ids[0] ?? ""]),
		);
		const before = itemRow(f, unknown);
		await run(hub, item);
		expect(
			ids.slice(1).map((id) => stateOf(hub, id)),
			name,
		).toEqual([end, end]);
		expect(itemRow(f, unknown), name).toEqual(before);
		f.native.store.write((tx) => tx.run("DELETE FROM main.outbox WHERE id=?", [unknown]));
	}
}, 120_000);

it("ends an item too that could not be read at first", { timeout: 120_000 }, async () => {
	let hub = await setup();
	const { f } = hub.p;
	for (const [name, end, run] of causes) {
		const found = await many(hub, 2),
			{ ids, item } = found,
			[first = ""] = ids,
			{ mac } = itemRow(f, first);
		hub = found.hub;
		damage(hub, "outbox", "id", first);
		// Its row is whole again as soon as the next item ends.
		withFault(
			f,
			`UPDATE ON outbox WHEN NEW.id='${item.id}'`,
			() => run(hub, item),
			`UPDATE outbox SET mac='${mac}' WHERE id='${first}'`,
		);
		expect(
			ids.map((id) => stateOf(hub, id)),
			name,
		).toEqual([end, end]);
	}
});

it("is found by the sweep although the row of another account is damaged", async () => {
	const hub = await setup(),
		broken = await open(hub, "APPROVED"),
		gone = await open(hub, "APPROVED");
	hub.p.f.native.store.write((tx) => {
		tx.run("UPDATE main.accounts SET account_json='{x' WHERE id=?", [broken.binding.accountId]);
		tx.run("DELETE FROM main.credentials WHERE owner_id=?", [gone.binding.accountId]);
	});
	expect(sweep(hub).page(null).ids).toEqual([gone.id]);
});

describe("more items than one page", () => {
	const PAGE = OUTBOX_WITHDRAW_PAGE_SIZE;
	const openIds = ({ p: { f } }: Hub): string[] =>
		f.native.store
			.read((db) =>
				db.all<{ id: string }>(
					"SELECT id FROM main.outbox WHERE state IN ('PENDING_APPROVAL','APPROVED') ORDER BY id",
				),
			)
			.map(({ id }) => id);

	const mode =
		(value: Account["mode"]): Step =>
		({ p: { f } }, { binding }) =>
			f.replaceAccount(binding.accountId, (now) => ({ ...now, mode: value }));
	const takenBack: [string, Trigger["end"], Step, Step][] = [
		[
			"the account may send again after it was read-only",
			CANCELLED,
			(hub, item) => commit(hub, triggers["the account turns read-only"], item),
			mode("full"),
		],
		[
			"a new sign-in follows a refused refresh",
			lost,
			(hub, item) => refreshed(hub, item, () => new CredentialRefreshError("invalid_grant")),
			signIn,
		],
	];
	it.each(takenBack)(
		"all end with their cause, so that none goes out with its old approval once %s",
		{ timeout: 120_000 },
		async (_name, end, lose, regain) => {
			const first = await setup(),
				other = await open(first, "APPROVED"),
				{ hub, ids, item } = await many(first, PAGE + 2);
			await lose(hub, item);
			regain(hub, item);
			expect(await claimItem(hub.p, item)).toEqual(refusedState);
			expect(ids.map((id) => stateOf(hub, id))).toEqual(ids.map(() => end));
			expect(openIds(hub)).toEqual([other.id]);
		},
	);

	it.each([
		["read-only", CANCELLED, mode("read_only")],
		[
			"without a credential",
			lost,
			({ p: { f, options } }: Hub, { binding }: Item) =>
				f.native.store.write((tx) =>
					options.vault.purgeOwnerInTransaction(tx, {
						ownerKind: "account",
						ownerId: binding.accountId,
					}),
				),
		],
	] as const)(
		"are ended by the sweep when the account is %s and nobody ended them, also after a restart",
		{ timeout: 120_000 },
		async (_name, end, lose) => {
			const first = await setup(),
				other = await open(first, "APPROVED"),
				{ hub, ids, item } = await many(first, PAGE + 2),
				{ f } = hub.p;
			lose(hub, item);
			expect(openIds(hub)).toEqual([other.id, ...ids].sort());
			expect(await claimItem(hub.p, item)).toEqual(refusedState);

			restarted(hub);
			const { pending } = nativeTickPorts(f.target, f.clock),
				page = pending.page(null),
				rest = pending.page(page.nextCursor);
			expect([page.ids, rest.ids]).toEqual([ids.slice(0, PAGE), ids.slice(PAGE)]);
			expect(ids.map((id) => pending.expire(id))).toEqual(ids.map(() => true));
			expect(ids.map((id) => stateOf(hub, id))).toEqual(ids.map(() => end));
			expect(openIds(hub)).toEqual([other.id]);
			expect(pending.page(null).ids).toEqual([]);
			expect(pending.expire(other.id)).toBe(false);
		},
	);

	/** Many items of one account, and what makes them all end. */
	const paged = causes.filter(([name]) =>
		[
			"the credential is revoked",
			"the plugin answers with another surface",
			"the plugin is switched off",
		].includes(name),
	);
	it.each(paged)(
		"end with their reason when %s, and for good if they are damaged",
		{ timeout: 120_000 },
		async (_name, end, run) => {
			const { hub, ids, item } = await many(await setup(), PAGE + 2),
				{ f } = hub.p,
				[first = ""] = ids,
				hundredth = ids[PAGE - 1] ?? "";
			for (const id of [first, hundredth]) damage(hub, "outbox", "id", id);
			const from = heads(f);
			await run(hub, item);
			for (const id of ids) {
				const damaged = id === first || id === hundredth;
				expect(stateOf(hub, id)).toEqual(damaged ? CANCELLED : end);
				expect(told(hub, id, from).log).toEqual(
					damaged ? ["outbox.damaged", "outbox.cancelled"] : ["outbox.voided"],
				);
			}
			// Both follow all the others.
			expect(
				f.native.store.read((db) =>
					db.all(
						"SELECT refs FROM main.audit_events WHERE action LIKE 'outbox.%' ORDER BY seq DESC LIMIT 4",
					),
				),
			).toEqual(
				[hundredth, hundredth, first, first].map((id) => ({ refs: canonicalize({ outbox: id }) })),
			);
			expect(openIds(hub)).toEqual([]);
		},
	);

	it("end in a write for each page after a switch-off, and in one write with any other cause", {
		timeout: 120_000,
	}, async () => {
		const { hub, ids, item } = await many(await setup(), PAGE + 2),
			{ f } = hub.p,
			[first = ""] = ids,
			whole = ids.slice(1),
			late = ids[PAGE] ?? "";
		damage(hub, "outbox", "id", first);
		const before = everything(f),
			// The second page, and then the end of the damaged one.
			steps: [statement: string, left: string[]][] = [
				[`UPDATE ON outbox WHEN NEW.id='${late}'`, [first, ...ids.slice(PAGE)]],
				["INSERT ON audit_events WHEN NEW.action='outbox.damaged'", [first]],
				[`UPDATE ON outbox WHEN NEW.id='${first}'`, [first]],
			];
		for (const [statement] of steps)
			for (const [name, , run] of paged.slice(0, 2))
				withFault(f, statement, () => {
					expect(() => run(hub, item), name).toThrow();
					expect(everything(f), name).toEqual(before);
				});
		for (const [statement, left] of steps)
			withFault(f, statement, () => {
				expect(() => switchOff(hub, item), statement).toThrow();
				expect(openIds(hub), statement).toEqual(left);
			});
		switchOff(hub, item);
		expect(openIds(hub)).toEqual([]);
		expect(stateOf(hub, first)).toEqual(CANCELLED);
		expect(whole.map((id) => stateOf(hub, id))).toEqual(
			whole.map(() => voided("plugin_quarantined")),
		);
	});

	it("end page by page as well when all of them are damaged", { timeout: 120_000 }, async () => {
		const { hub, ids, item } = await many(await setup(), PAGE + 2),
			{ f } = hub.p,
			last = ids.slice(PAGE);
		f.native.store.write((tx) => tx.run("UPDATE main.outbox SET mac=?", ["0".repeat(64)]));
		withFault(f, `UPDATE ON outbox WHEN NEW.id='${last[0]}'`, () =>
			expect(() => switchOff(hub, item)).toThrow(),
		);
		expect(openIds(hub)).toEqual(last);
		switchOff(hub, item);
		expect(ids.map((id) => stateOf(hub, id))).toEqual(ids.map(() => CANCELLED));
	});

	it("end all at once when their plugin is switched off or answers with another surface", {
		timeout: 120_000,
	}, async () => {
		const first = await setup(),
			{ f } = first.p,
			pluginInstanceId = newId(f.time.wall),
			mine: Parameters<typeof proposal>[1] = {
				account: (value) => ({ ...value, pluginInstanceId }),
			},
			other = await open(first, "APPROVED"),
			ids = [PAGE + 1, 1].flatMap((count) => manySends(f, count, mine).ids),
			hub = restarted(first);
		expect(openIds(hub)).toEqual([other.id, ...ids].sort());
		undone(hub, ({ sql }) => {
			hub.plugins.surfaceReplaced(sql, pluginInstanceId);
			expect(
				sql.all("SELECT id FROM main.outbox WHERE state IN ('PENDING_APPROVAL','APPROVED')"),
			).toEqual([{ id: other.id }]);
		});
		expect(openIds(hub)).toEqual([other.id, ...ids].sort());
		hub.plugins.switchedOff({ pluginInstanceId });
		expect(ids.map((id) => stateOf(hub, id))).toEqual(ids.map(() => voided("plugin_quarantined")));
		expect(openIds(hub)).toEqual([other.id]);
	});
});

it("ends what is left when an account is retired, and keeps the reason that came first", async () => {
	const hub = await setup(),
		{ accounts, database, p } = hub,
		{ f } = p,
		item = await open(hub, "APPROVED"),
		{ accountId } = item.binding,
		owner = native.owner(f.native);
	// This account came to be disconnected before its items were ended with it.
	f.replaceAccount(accountId, (value) => ({ ...value, status: "disconnecting" }));
	expect(stateOf(hub, item.id)).toEqual(["APPROVED", null]);
	database.write((scope) => {
		accounts.retire(
			scope,
			owner,
			accountId,
			accounts.get(scope, owner, accountId)?.generation ?? 0,
		);
	});
	expect(stateOf(hub, item.id)).toEqual(CANCELLED);
	const second = await open(hub, "APPROVED");
	commit(hub, { end: lost, run: invalidated("revoke") }, second);
	hub.database.write((scope) => void account({ status: "disconnecting" })(hub, scope, second));
	expect(stateOf(hub, second.id)).toEqual(lost);
});

it("refuses a wrong id, transaction or target, and undoes the write that asked", async () => {
	const hub = await setup(),
		{ p, database, plugins } = hub,
		{ f } = p,
		item = await open(hub, "APPROVED"),
		pluginInstanceId = f.native.store.read((db) => pluginOf(db, item)),
		before = everything(f),
		ends = endNativeAccountSends(f.target);
	for (const id of ["", "not-an-id", undefined, null, {}] as never[]) {
		expect(() => database.write(({ sql }) => ends(sql, id))).toThrow();
		expect(() => database.write(({ sql }) => plugins.surfaceReplaced(sql, id))).toThrow();
		expect(() => plugins.switchedOff({ pluginInstanceId: id })).toThrow();
	}
	const { sql: over } = database.write((scope) => scope);
	expect(() => ends(over, item.binding.accountId)).toThrow();
	expect(() => plugins.surfaceReplaced(over, pluginInstanceId)).toThrow();
	for (const wrong of [undefined, {}, { ...f.target }])
		expect(() =>
			database.write(({ sql }) => endNativeAccountSends(wrong)(sql, item.binding.accountId)),
		).toThrow();
	expect(everything(f)).toEqual(before);
	f.target.destroy();
	expect(() => plugins.switchedOff({ pluginInstanceId })).toThrow();
	expect(everything(f)).toEqual(before);
});
