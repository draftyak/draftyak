import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { type RevisionFixture, revisionFixture } from "./revision-fixture.ts";

let f: RevisionFixture;
beforeEach(async () => {
	f = await revisionFixture();
});
afterEach(() => {
	for (const service of f.services) service.destroy();
	for (const store of f.stores) store.close();
	f.audit.destroy();
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
const rows = () =>
	f.store.read((db) => ({
		headers: db.all("SELECT * FROM native_drafts ORDER BY id"),
		revisions: db.all("SELECT * FROM native_draft_revisions ORDER BY draft_id,rev"),
		audit: db.all<{ action: string }>("SELECT * FROM audit_events ORDER BY seq"),
	}));

describe("a draft's discard in its store", () => {
	it.each(["email", "chat"] as const)("ends an open %s draft and nothing else", (channel) => {
		const input = f.make(channel);
		const bound = f.bind(input);
		const current = f.create(input);
		const before = rows();
		f.time.now += 1000;
		const discarded = f.store.write((tx) =>
			f.revisions.discardInTransaction(tx, { ...bound, expectedRev: 1 }),
		);
		expect(discarded).toEqual({
			...current,
			draft: { ...current.draft, state: "discarded", updatedAt: f.time.now },
		});
		expect(f.revisions.current(bound)).toEqual(discarded);
		const after = rows();
		expect(after.revisions).toEqual(before.revisions);
		expect(after.audit.slice(before.audit.length)).toMatchObject([{ action: "draft.discarded" }]);
	});
	it("never moves a draft's time back and records a clock that did", () => {
		const input = f.make();
		const { draft } = f.create(input);
		f.time.now -= 5000;
		const discarded = f.store.write((tx) =>
			f.revisions.discardInTransaction(tx, { ...f.bind(input), expectedRev: 1 }),
		);
		expect(discarded.draft.updatedAt).toBe(draft.updatedAt);
		expect(
			rows()
				.audit.slice(-2)
				.map(({ action }) => action),
		).toEqual(["draft.clock_skew", "draft.discarded"]);
	});
	it("leaves no write when a caught refusal is committed", () => {
		const input = f.make();
		const bound = f.bind(input);
		const [open, locked, discarded] = [bound, f.make(), f.make()];
		f.create(input);
		const frozen = f.snapshot(f.create(locked));
		f.create(discarded);
		f.store.write((tx) => {
			f.freeze.freezeInTransaction(tx, f.bind(locked), 1, frozen);
			f.revisions.discardInTransaction(tx, { ...f.bind(discarded), expectedRev: 1 });
		});
		const before = rows();
		const refusals: ((tx: SqlTransaction) => unknown)[] = [
			(tx) => f.revisions.discardInTransaction(tx, { ...open, expectedRev: 2 }),
			(tx) => f.revisions.discardInTransaction(tx, { ...open, draftId: newId(), expectedRev: 1 }),
			(tx) => f.revisions.discardInTransaction(tx, { ...open, accountId: newId(), expectedRev: 1 }),
			(tx) => f.revisions.discardInTransaction(tx, { ...f.bind(locked), expectedRev: 1 }),
			(tx) => f.revisions.discardInTransaction(tx, { ...f.bind(discarded), expectedRev: 1 }),
			(tx) => f.revisions.discardInTransaction(tx, bound as never),
		];
		for (const refused of refusals)
			f.store.write((tx) => {
				expect(() => refused(tx)).toThrow("Draft revision unavailable");
			});
		expect(rows()).toEqual(before);
	});
});
