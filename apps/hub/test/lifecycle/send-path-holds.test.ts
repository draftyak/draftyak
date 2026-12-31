import { afterEach, beforeEach, expect, it } from "vitest";
import type { CredentialValue } from "../../src/credentials/vault.ts";
import type { SendChannel, SendChannelParts } from "../../src/lifecycle/send-path.ts";
import type {
	ChannelHooks,
	HoldKind,
	HoldView,
	PreclaimObservation,
	PreclaimTarget,
} from "../../src/outbox/scheduler-ports.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { StartOptions } from "./send-path-fixture.ts";

requireLoopbackNetworkGuard();
const { MINUTE, SECOND, SendHub } = await import("./send-path-fixture.ts");
const { tamper } = await import("../outbox/claim-fixture.ts");
const { credential, credentialOf } = await import("../outbox/claim-port-fixture.ts");
const { observe } = await import("../outbox/scheduler-fixture.ts");
const { EventLog } = await import("../../src/events/log.ts");

let hub: Awaited<ReturnType<typeof SendHub.open>>;
/** Where the log and the events ended at the last look. */
let seen: { entry: number; event: number };
beforeEach(async () => {
	hub = await SendHub.open();
	seen = { entry: 0, event: 0 };
});
afterEach(async () => {
	await hub.close();
});

interface News {
	readonly entries: readonly unknown[];
	readonly events: readonly unknown[];
}
const NOTHING: News = { entries: [], events: [] };
const until = (moment: number): number => moment - hub.clock.wall;

/** Each hold in the log and each event of the item's account since the last look, in full. */
function news({ binding: { accountId } }: ApprovedItem): News {
	const { accountDatabase, native } = hub.f,
		log = new EventLog(accountDatabase, Date.now),
		userId = native.registry.currentState().ownerUserId ?? expect.unreachable();
	return accountDatabase.write((scope) => {
		const entries = accountDatabase
			.sql(scope)
			.all<{ seq: number }>(
				"SELECT seq,at,action,actor_kind,actor_id,refs FROM main.audit_events WHERE seq>? AND action LIKE 'outbox.held%' ORDER BY seq",
				[seen.entry],
			);
		// As a device's stream reads them, which needs no second page here.
		const { events, lastSeq } = log.page(scope, { userId, afterSeq: seen.event });
		seen = { entry: entries.at(-1)?.seq ?? seen.entry, event: lastSeq };
		return {
			entries: entries.map(({ seq: _, ...entry }) => entry),
			events: events
				.filter((event) => event.accountId === accountId)
				.map(({ seq: _, ...event }) => event),
		};
	});
}
/** All that a hold of the item, or of its account, may add. */
function notice(
	{ id, binding: { accountId } }: ApprovedItem,
	kind: HoldKind,
	scope: HoldView["scope"],
): News {
	return {
		entries: [
			{
				at: expect.any(Number),
				action: `outbox.held.${kind}`,
				actor_kind: "hub",
				actor_id: null,
				refs: JSON.stringify({ account: accountId, ...(scope === "item" && { outbox: id }) }),
			},
		],
		events: [
			{
				userId: hub.f.native.registry.currentState().ownerUserId,
				accountId,
				dataClass: "hub.state",
				kind: "outbox.changed",
				ids: [id],
				at: expect.any(Number),
			},
		],
	};
}

/** What the provider answers right before a send, with its clock this far from the hub's. */
function answer(
	{ readId, accountId }: PreclaimTarget,
	{ clock }: SendChannelParts,
	aheadMs = 0,
): PreclaimObservation {
	const wall = clock.wallMs(),
		mono = clock.monotonicMs(),
		times = { requestWall: wall, requestMono: mono, responseWall: wall, responseMono: mono };
	return {
		date: observe(wall + aheadMs, times, readId, accountId),
		complete: true,
		facts: "unchanged",
		newestInbound: null,
	};
}

interface Trouble extends Pick<StartOptions, "change"> {
	readonly end: () => void;
}
type Cause = (item: ApprovedItem) => Trouble;
/** The channel's checks fail like this until the trouble is over. */
const failing =
	(checks: (parts: SendChannelParts) => Partial<ChannelHooks>): Cause =>
	() => {
		let over = false;
		return {
			change(channel, parts) {
				const { preclaim = channel.hooks.preclaim, preflight } = checks(parts);
				return {
					...channel,
					hooks: {
						preclaim: (...given) => (over ? channel.hooks.preclaim : preclaim)(...given),
						...(preflight && {
							preflight: async (...given) => (over ? { ok: true } : preflight(...given)),
						}),
					},
				};
			},
			end() {
				over = true;
			},
		};
	};
const refused = async (): Promise<never> => {
	throw new Error("DYTEST-private");
};
const unread = failing(() => ({ preclaim: refused }));
const skewed = failing((parts) => ({
	preclaim: async (target) => answer(target, parts, 3 * MINUTE),
}));
/** A token that ends within a minute of the send, and that nothing exchanges. */
const ending: Cause = (item) => {
	const owner = credentialOf(item);
	let signIn = (_expiresAt: number | null): void => {};
	return {
		change(channel, { store, vault }) {
			signIn = (expiresAt) =>
				store.write((tx) => {
					const { reference } = vault.describeBindingInTransaction(tx, owner),
						token = { ...credential("chat"), expiresAt } as CredentialValue;
					vault.replaceInTransaction(tx, reference, owner, token);
				});
			signIn(item.notBefore + 30 * SECOND);
			return channel;
		},
		end: () => signIn(null),
	};
};
const unavailable: Cause = () => {
	let mode: "full" | "unavailable" = "unavailable";
	return {
		change: (channel: SendChannel) => ({ ...channel, modes: { mode: () => mode } }),
		end() {
			mode = "full";
		},
	};
};
const denied: Cause = () => {
	const allow = hub.policy;
	hub.policy = () => ({ kind: "deny", policies: ["DYTEST.policy"] });
	return {
		end() {
			hub.policy = allow;
		},
	};
};
const damaged: Cause = ({ id }) => {
	const { store } = hub.f.native,
		mac = store.read((db) =>
			db.get<{ mac: string }>("SELECT mac FROM main.outbox WHERE id=?", [id]),
		),
		set = (value = "0".repeat(64)) =>
			store.write((tx) => tx.run("UPDATE main.outbox SET mac=? WHERE id=?", [value, id]));
	set();
	return { end: () => void set(mac?.mac) };
};

it.each([
	["its channel says that the account can't send", "account", "item", unavailable],
	["the account's token ends and can't be exchanged", "account", "account", ending],
	[
		"the provider's answer has no time",
		"clock",
		"account",
		failing((parts) => ({
			preclaim: async (target) => ({ ...answer(target, parts), date: null as never }),
		})),
	],
	["the provider's clock is far from the hub's", "skew", "account", skewed],
	["the conversation can't be read", "read", "item", unread],
	[
		"the check ahead of the send fails",
		"preflight",
		"account",
		failing(() => ({
			preflight: refused,
		})),
	],
	["the claim refuses the message", "data", "item", denied],
	["the account's messages can't be read", "data", "account", damaged],
] as const)("notes once that a message is held, because %s", async (_, kind, scope, cause) => {
	const item = await hub.approve("at"),
		{ change, end } = cause(item);
	news(item);
	const run = await hub.start({ ...(change && { change }) });
	await hub.pass(until(item.notBefore) + 20 * SECOND);
	const held = { accountId: item.binding.accountId, outboxId: scope === "item" ? item.id : null };
	expect(run.path.holds()).toEqual([expect.objectContaining({ ...held, kind, scope })]);
	expect(news(item)).toEqual(notice(item, kind, scope));

	await hub.pass(2 * MINUTE);
	expect(run.path.holds()).toEqual([expect.objectContaining({ ...held, kind, scope })]);
	expect(news(item)).toEqual(NOTHING);

	end();
	await hub.pass(MINUTE);
	expect(run.chat?.requests).toEqual([item.id]);
	expect(news(item).entries).toEqual([]);
});

it("notes once that a damaged id holds the account, in an event without ids", async () => {
	const item = await hub.approve("at"),
		{ entries, events } = notice(item, "data", "account");
	news(item);
	hub.alter(
		`PRAGMA foreign_keys=OFF; UPDATE outbox SET id='${"!".repeat(26)}' WHERE id='${item.id}'`,
	);
	const run = await hub.start();
	await hub.pass(until(item.notBefore) + 20 * SECOND);
	expect(run.path.holds()).toEqual([expect.objectContaining({ kind: "data", scope: "account" })]);
	expect(news(item)).toEqual({ entries, events: [{ ...(events[0] as object), ids: [] }] });
	await hub.pass(2 * MINUTE);
	expect(news(item)).toEqual(NOTHING);
});

/** The provider can't say yet that the item is due, so nothing holds it, and it goes on waiting. */
const EARLY = -MINUTE;
it.each([
	["read", "item"],
	["skew", "account"],
] as const)("notes a hold again that has ended and come back: %s", async (kind, scope) => {
	const item = await hub.approve("at");
	let ok = false;
	news(item);
	const run = await hub.start({
		change: (channel, parts) => ({
			...channel,
			hooks: {
				preclaim: async (target) =>
					!ok && kind === "read" ? refused() : answer(target, parts, ok ? EARLY : 3 * MINUTE),
			},
		}),
	});
	await hub.pass(until(item.notBefore) + 5 * SECOND);
	expect(news(item)).toEqual(notice(item, kind, scope));
	ok = true;
	await hub.pass(15 * SECOND);
	expect(run.path.holds()).toEqual([]);
	expect(news(item)).toEqual(NOTHING);
	ok = false;
	await hub.pass(15 * SECOND);
	expect(run.path.holds()).toHaveLength(1);
	expect(news(item)).toEqual(notice(item, kind, scope));
});

it.each([
	["entry", "audit_events WHEN NEW.action LIKE 'outbox.held%'"],
	["event", "events WHEN NEW.data_class='hub.state'"],
])(
	"leaves no half behind while the store refuses the %s, sends for the others, and then notes it once",
	async (_, row) => {
		const item = await hub.approve("at"),
			other = await hub.approve("at"),
			held = item.binding.accountId;
		hub.alter(
			`CREATE TRIGGER dytest_fault BEFORE INSERT ON ${row} BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END`,
		);
		news(item);
		const run = await hub.start({
			change: (channel) => ({
				...channel,
				modes: { mode: (accountId) => (accountId === held ? "unavailable" : "full") },
			}),
		});
		await hub.pass(until(item.notBefore) + MINUTE);
		expect(run.path.holds()).toHaveLength(1);
		expect(news(item)).toEqual(NOTHING);
		expect(run.chat?.requests).toEqual([other.id]);
		expect(hub.state(other).state).toBe("SENT");

		hub.alter("DROP TRIGGER dytest_fault");
		await hub.pass(20 * SECOND);
		expect(news(item)).toEqual(notice(item, "account", "item"));
		await hub.pass(MINUTE);
		expect(news(item)).toEqual(NOTHING);
		expect(run.errors).toEqual(["SCHEDULER_STORE"]);
	},
);

it("adds nothing to a damaged log, names the failure, and notes the hold once when the log is right again", async () => {
	const item = await hub.approve("at"),
		{ change } = unread(item);
	news(item);
	const run = await hub.start({ ...(change && { change }) });
	await hub.pass(until(item.notBefore) - 20 * SECOND);
	tamper(hub.f, "audit_events", "SET at=at+1 WHERE seq=2");
	await hub.pass(2 * MINUTE);
	const meanwhile = news(item);
	tamper(hub.f, "audit_events", "SET at=at-1 WHERE seq=2");
	expect(run.path.holds()).toEqual([expect.objectContaining({ kind: "read", scope: "item" })]);
	expect(meanwhile).toEqual(NOTHING);
	expect(run.errors).toEqual(["SCHEDULER_STORE"]);

	await hub.pass(20 * SECOND);
	expect(news(item)).toEqual(notice(item, "read", "item"));
	await hub.pass(MINUTE);
	expect(news(item)).toEqual(NOTHING);
});

it.each([
	["read", "item", unread],
	["skew", "account", skewed],
	["data", "account", damaged],
] as const)("doesn't note a hold again that outlasts the hub: %s", async (kind, scope, cause) => {
	const item = await hub.approve("at"),
		{ change, end } = cause(item),
		options = { ...(change && { change }) };
	news(item);
	const first = await hub.start(options);
	await hub.pass(until(item.notBefore) + 20 * SECOND);
	const { entries, events } = notice(item, kind, scope);
	expect(news(item)).toEqual({ entries, events });
	await first.lifecycle.stop("shutdown");
	expect(first.path.holds()).toHaveLength(1);

	const next = await hub.start({ ...options, session: await hub.reopen() });
	await hub.pass(2 * MINUTE);
	expect(next.path.holds()).toEqual([expect.objectContaining({ kind, scope })]);
	// A device that read right after the start has seen no hold yet, so it reads once more.
	expect(news(item)).toEqual({ entries: [], events });

	end();
	await hub.pass(MINUTE);
	expect([...(first.chat?.requests ?? []), ...(next.chat?.requests ?? [])]).toEqual([item.id]);
	expect(news(item).entries).toEqual([]);
});

it("doesn't enter a hold again that outlasts the hub, even when the first notice after the start fails", async () => {
	const item = await hub.approve("at"),
		{ change } = unread(item),
		options = { ...(change && { change }) },
		{ entries, events } = notice(item, "read", "item");
	news(item);
	const first = await hub.start(options);
	await hub.pass(until(item.notBefore) + 20 * SECOND);
	expect(news(item)).toEqual({ entries, events });
	await first.lifecycle.stop("shutdown");

	const session = await hub.reopen();
	hub.alter(
		"CREATE TRIGGER dytest_fault BEFORE INSERT ON events WHEN NEW.data_class='hub.state' BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END",
	);
	const next = await hub.start({ ...options, session });
	await hub.pass(MINUTE);
	expect(news(item)).toEqual(NOTHING);
	expect(next.errors).toEqual(["SCHEDULER_STORE"]);

	hub.alter("DROP TRIGGER dytest_fault");
	await hub.pass(MINUTE);
	expect(news(item)).toEqual({ entries: [], events });
});
