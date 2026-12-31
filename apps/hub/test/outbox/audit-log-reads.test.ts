import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { watchLog } = await import("../audit/segment-fixture.ts");
const { approved, claimItem, portFixture } = await import("./claim-port-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { endNativeOutboxForDisconnectInTransaction } = await import("../../src/outbox/propose.ts");
const { voidNativeOutboxItem } = await import("../../src/outbox/void.ts");

type Port = Awaited<ReturnType<typeof portFixture>>;
const ports: Port[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const p of ports.splice(0)) await p.close();
});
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
			disconnect: async () => {
				const item = await approved(p, "now", "email"),
					{ accountId } = item.binding;
				expect(await claimItem(p, item)).toMatchObject({ kind: "claimed" });
				store.write((tx) =>
					tx.run("UPDATE main.outbox SET state='APPROVED' WHERE id=?", [item.id]),
				);
				f.replaceAccount(accountId, (value) => ({ ...value, status: "disconnecting" }));
				expect(
					f.accountDatabase.write(({ sql }) =>
						endNativeOutboxForDisconnectInTransaction(f.target, sql, accountId),
					),
				).toEqual({ cancelled: 0, unknown: 1, damaged: 1 });
			},
		};
	for (const [name, step] of Object.entries(steps)) {
		await step();
		expect(seen.checked.length, name).toBeGreaterThan(0);
		expect(Math.min(...seen.checked.splice(0)), name).toBeGreaterThanOrEqual(seeded);
		expect(seen.scans, name).toEqual([]);
	}
});
