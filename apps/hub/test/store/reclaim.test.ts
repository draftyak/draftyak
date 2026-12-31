import { randomBytes } from "node:crypto";
import { rmSync, statSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AUDIT_STEP_ROWS, AuditChain } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import { openEncrypted } from "../../src/store/open.ts";
import { RECLAIM_MAX_PAGES } from "../../src/store/store.ts";
import { watchChainReads } from "../audit/segment-fixture.ts";
import { fixture, nativeBinding } from "./helpers.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
	f = await fixture();
});
afterEach(() => {
	f.store.close();
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});

const kept = (): readonly unknown[] =>
	f.store.read((db) => db.all("SELECT id,created_at FROM main.test_rows ORDER BY created_at"));
/** The decrypted pages of the file, free ones included. */
function pages(): Buffer {
	const db = openEncrypted({ filename: f.filename, nativeBinding }, f.key);
	try {
		return db.serialize();
	} finally {
		db.close();
	}
}
function fill(needle: string): void {
	f.store.write((tx) => {
		for (let row = 0; row < 600; row++)
			tx.run("INSERT INTO main.test_rows(id,created_at) VALUES(?,?)", [
				`${needle}-${row}-${"x".repeat(4_000)}`,
				row,
			]);
	});
	f.store.write((tx) => tx.run("DELETE FROM main.test_rows WHERE created_at>=3"));
}

it("shrinks the file in bounded passes and leaves the kept rows alone", () => {
	const needle = `DYTEST-${randomBytes(12).toString("hex")}`;
	fill(needle);
	f.store.checkpoint();
	const before = kept(),
		size = statSync(f.filename).size;
	const first = f.store.reclaim(64);
	expect(first.reclaimed).toBe(64);
	expect(first.remaining).toBeGreaterThan(64);
	expect(Object.isFrozen(first)).toBe(true);
	let last = first;
	for (let pass = 0; pass < 40 && last.remaining > 0; pass++) {
		last = f.store.reclaim(64);
		expect(last.reclaimed).toBeLessThanOrEqual(64);
	}
	expect(last.remaining).toBe(0);
	expect(f.store.reclaim()).toEqual({ reclaimed: 0, remaining: 0 });
	expect(kept()).toEqual(before);
	f.store.checkpoint();
	expect(statSync(f.filename).size).toBeLessThan(size / 2);
	const image = pages();
	expect(image.includes(`${needle}-2-`)).toBe(true);
	expect(image.includes(`${needle}-3-`)).toBe(false);
	expect(image.includes(`${needle}-599-`)).toBe(false);
});

it("lets the daily read of the audit log go on in between", () => {
	const key = f.key.derive("audit"),
		audit = new AuditChain(key),
		total = AUDIT_STEP_ROWS * 2 + 20;
	f.store.write((tx) => {
		for (let row = 0; row < total; row++)
			audit.append(tx, {
				id: newId(),
				at: 1_800_000_000_000,
				action: "hub.seed",
				actor: { kind: "hub", id: null },
				refs: { device: newId() },
			});
	});
	fill("DYTEST-audit");
	const step = () => f.store.read((db) => audit.verifyStep(db));
	try {
		expect(step()).toEqual({ rows: AUDIT_STEP_ROWS, more: true });
		expect(f.store.reclaim(64).reclaimed).toBe(64);
		expect(step()).toEqual({ rows: AUDIT_STEP_ROWS, more: true });
		expect(f.store.reclaim(64).reclaimed).toBe(64);
		expect(step()).toEqual({ rows: 20, more: false });
		expect(f.store.reclaim(64).reclaimed).toBe(64);
		const reads = watchChainReads();
		f.store.read((db) => audit.verify(db));
		expect(reads).toEqual([total]);
	} finally {
		vi.restoreAllMocks();
		audit.destroy();
		key.fill(0);
	}
});

it("refuses bad limits, a store in use or in an upgrade, and a closed store", async () => {
	fill("DYTEST-refused");
	const free = f.store.reclaim(1).remaining;
	for (const limit of [0, -1, 1.5, Number.NaN, RECLAIM_MAX_PAGES + 1, "8" as unknown as number])
		expect(() => f.store.reclaim(limit)).toThrow(RangeError);
	const inUse = () => {
		expect(() => f.store.reclaim()).toThrow("already in use");
	};
	f.store.write(inUse);
	f.store.read(inUse);
	// An upgrade copies the file before its first change, so nothing else may write until it ends.
	await f.store.upgrade(async () => inUse());
	expect(f.store.reclaim(1).remaining).toBe(free - 1);
	f.store.close();
	expect(() => f.store.reclaim()).toThrow("unavailable");
});
