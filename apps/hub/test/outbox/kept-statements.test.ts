import { afterEach, expect, it, vi } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const library = await vi.hoisted(async () =>
	(await import("../store/library-statements.ts")).watchLibrary(),
);
const { approved, claimItem, portFixture } = await import("./claim-port-fixture.ts");
const { voidNativeOutboxItem } = await import("../../src/outbox/void.ts");

const ports: Awaited<ReturnType<typeof portFixture>>[] = [];
afterEach(async () => {
	for (const p of ports.splice(0)) await p.close();
});

it("saves, approves, claims and ends more sends with the statements of the first", async () => {
	const p = await portFixture(),
		{ f } = p;
	ports.push(p);
	const send = async (): Promise<void> => {
		const { account, binding, current } = f.candidate({ channel: "email" });
		f.native.store.write((tx) =>
			f.revisions.appendInTransaction(tx, {
				...binding,
				expectedRev: current.revision.rev,
				content: { ...current.revision.content, body: "DYTEST changed" },
				flags: [],
				author: { kind: "owner", id: account.userId },
			}),
		);
		expect(await claimItem(p, await approved(p, "now", "email"))).toMatchObject({
			kind: "claimed",
		});
		const { id } = await approved(p, "at", "email");
		expect(
			f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, id, "policy")),
		).toBe(true);
	};
	await send();
	library.made.length = 0;
	for (let n = 0; n < 2; n++) await send();
	// Only a look-up in the audit log has values in its text, the numbers of the rows. It isn't kept.
	const lookUps = library.made.filter(({ sql }) => sql.includes(" WHERE seq IN ("));
	expect(library.made.filter((entry) => !lookUps.includes(entry)).map(({ sql }) => sql)).toEqual(
		[],
	);
	expect(lookUps.length).toBeGreaterThan(0);
	expect(lookUps.every(({ uses }) => uses === 1)).toBe(true);
});
