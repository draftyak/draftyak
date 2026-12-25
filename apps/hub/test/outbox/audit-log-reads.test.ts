import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { approved, claimItem, portFixture } = await import("./claim-port-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { voidNativeOutboxItem } = await import("../../src/outbox/void.ts");

type Port = Awaited<ReturnType<typeof portFixture>>;
const ports: Port[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const p of ports.splice(0)) await p.close();
});
/** The rows that chain checks read, and the statements that go through the whole audit log. */
function watchLog(): { checked: number[]; scans: string[] } {
	const seen = { checked: [] as number[], scans: [] as string[] },
		prepare = Database.prototype.prepare;
	vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
		this: Database.Database,
		sql,
	) {
		const statement = (prepare<unknown[]>).call(this, sql);
		if (!sql.includes("main.audit_events") || sql.startsWith("INSERT")) return statement;
		const watch =
			<T>(read: (...bindings: unknown[]) => T, rows: (result: T) => unknown[]) =>
			(...bindings: unknown[]): T => {
				const plan = (prepare<unknown[]>).call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...bindings);
				if (plan.some((step) => (step as { detail: string }).detail.startsWith("SCAN")))
					seen.scans.push(sql);
				const result = read.apply(statement, bindings);
				// Only the chain's own row queries qualify the seq column with its table.
				if (sql.includes("main.audit_events.seq"))
					for (const row of rows(result)) seen.checked.push((row as { seq: number }).seq);
				return result;
			};
		statement.all = watch(statement.all, (rows) => rows);
		statement.get = watch(statement.get, (row) => (row ? [row] : []));
		return statement;
	});
	return seen;
}

it("saves, approves, claims and ends a send without going through the whole audit log", async () => {
	const p = await portFixture(),
		{ f } = p,
		{ store, audit } = f.native;
	ports.push(p);
	const seeded = store.write((tx) => {
		for (let row = 0; row < 300; row++)
			audit.append(tx, {
				id: newId(),
				at: f.time.wall,
				action: "hub.seed",
				actor: { kind: "hub", id: null },
				refs: { device: newId() },
			});
		return tx.get<{ seq: number }>("SELECT audit_seq AS seq FROM main.audit_meta")?.seq as number;
	});
	store.read((db) => audit.verify(db));
	const seen = watchLog(),
		steps: Record<string, () => unknown> = {
			save: () => {
				const { account, binding, current } = f.candidate({ channel: "email" });
				store.write((tx) =>
					f.revisions.appendInTransaction(tx, {
						...binding,
						expectedRev: current.revision.rev,
						content: { ...current.revision.content, body: "DYTEST changed" },
						flags: [],
						author: { kind: "owner", id: account.userId },
					}),
				);
			},
			claim: async () =>
				expect(await claimItem(p, await approved(p, "now", "email"))).toMatchObject({
					kind: "claimed",
				}),
			void: async () => {
				const { id } = await approved(p, "at", "email");
				expect(
					f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, id, "policy")),
				).toBe(true);
			},
		};
	for (const [name, step] of Object.entries(steps)) {
		await step();
		expect(seen.checked.length, name).toBeGreaterThan(0);
		expect(Math.min(...seen.checked.splice(0)), name).toBeGreaterThanOrEqual(seeded);
		expect(seen.scans, name).toEqual([]);
	}
});
