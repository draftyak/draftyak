import { afterAll, beforeAll, expect, it } from "vitest";
import type { MetadataAccountRef } from "../../src/sync/apply.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { Mailbox } from "./mailbox-fixture.ts";

requireLoopbackNetworkGuard();
const [
	{ JobQueue },
	{ systemClock },
	{ newId },
	{ CONTENT_NAMESPACES, HUB_NAMESPACES },
	{ CONTENT_PURGE_BATCH, NativeMetadataStore },
	{ bootstrap, closeFixture, fixture, owner },
	{ mailbox },
] = await Promise.all([
	import("../../src/jobs/queue.ts"),
	import("../../src/kernel/clock.ts"),
	import("../../src/kernel/ids.ts"),
	import("../../src/kernel/namespaces.ts"),
	import("../../src/sync/apply.ts"),
	import("../authz/native-fixture.ts"),
	import("./mailbox-fixture.ts"),
]);

let native: Awaited<ReturnType<typeof fixture>>;
const open: Mailbox[] = [];
const connect = (address: string): Mailbox => {
	const { store, audit, registry: devices, key } = native;
	const made = mailbox({ store, audit, devices, key, ownerUserId: owner(native) }, address);
	open.push(made);
	return made;
};
beforeAll(async () => {
	const own = Object.entries(HUB_NAMESPACES).filter(
		([name]) => !["audit", "core", "devices"].includes(name),
	);
	native = await fixture({ ...Object.fromEntries(own), ...CONTENT_NAMESPACES });
	await bootstrap(native);
}, 60_000);
afterAll(async () => {
	for (const made of open) made.destroy();
	if (native) await closeFixture(native);
});

const links = ({ account }: Mailbox): number | undefined =>
	native.store.read(
		(db) =>
			db.get<{ links: number }>(
				"SELECT count(*) AS links FROM main.native_reply_sources WHERE json_extract(payload,'$.source.account.accountId')=?",
				[account.id],
			)?.links,
	);

it("takes an account's reply links with its mail, in bounded steps, and nobody else's", async () => {
	const gone = connect("dytest-gone@example.invalid");
	const kept = connect("dytest-kept@example.invalid");
	kept.answer(await kept.receive());
	const { draft } = gone.answer(await gone.receive());
	// Copies of the real link and its draft: making a thousand of them takes too long.
	native.store.write((tx) => {
		for (const [table, key, rest] of [
			["native_drafts", "id", "payload,audit_seq,mac"],
			["native_draft_revisions", "draft_id", "rev,payload,previous,mac"],
			["native_reply_sources", "draft_id", "initial_rev,payload,mac"],
		])
			tx.run(
				`INSERT INTO main.${table}(${key},${rest})
 WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM copies WHERE n<?)
 SELECT printf('%026d',n),${rest} FROM copies,main.${table} WHERE ${key}=?`,
				[2 * CONTENT_PURGE_BATCH, draft.id],
			);
	});
	const { account, accounts, database, events } = gone;
	const ownerId = owner(native);
	const jobs = new JobQueue(database, events, systemClock);
	const metadata = new NativeMetadataStore(
		database,
		accounts,
		native.registry,
		jobs,
		events,
		systemClock,
	);
	const { generation } = database.write((scope) =>
		accounts.replace(scope, { ...account, status: "disconnecting" }, 1),
	);
	const ref: MetadataAccountRef = {
		accountId: account.id,
		generation,
		pluginInstanceId: account.pluginInstanceId,
		ownerEpoch: native.store.read((db) => native.registry.state(db).epoch),
		mode: account.mode,
	};
	let lease = database.write((scope) => {
		const id = newId();
		jobs.enqueue(scope, { id, accountId: account.id, ownerId, kind: "retention", refId: newId() });
		return jobs.claim(scope, account.id, id) ?? null;
	});
	const left = [links(gone)];
	while (lease !== null) {
		const current = lease;
		lease = database.write((scope) => metadata.purge(scope, current, ref)).lease;
		left.push(links(gone));
	}
	expect(left).toEqual([1001, 501, 1, 0]);
	expect(links(kept)).toBe(1);
});
