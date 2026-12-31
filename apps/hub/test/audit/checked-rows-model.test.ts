import { rmSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { newId } from "../../src/kernel/ids.ts";
import type { SqlReader, SqlTransaction } from "../../src/store/store.ts";
import { fixture, nativeBinding } from "../store/helpers.ts";
import { type AuditHead, type AuditRow, appendForgedRow } from "./segment-fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let key: Buffer;
let audit: AuditChain;
let clock: { mono: number; monotonicMs(): number };
let other: Database.Database;
beforeEach(async () => {
	f = await fixture();
	key = f.key.derive("audit");
	clock = { mono: 5, monotonicMs: () => clock.mono };
	audit = new AuditChain(key, clock);
	const dbKey = f.key.derive("db");
	other = new Database(f.filename, { nativeBinding });
	other.pragma("cipher='chacha20'");
	other.key(dbKey);
	dbKey.fill(0);
});
afterEach(() => {
	other.close();
	f.store.close();
	audit.destroy();
	key.fill(0);
	f.key.destroy();
	rmSync(f.dir, { recursive: true, force: true });
});
const TRIGGERS = ["audit_no_update", "audit_no_delete"];
const COLUMNS = "seq,id,at,action,actor_kind,actor_id,refs,previous,mac";
const outcome = (work: () => void): string => {
	try {
		work();
		return "passes";
	} catch (error) {
		return (error as Error).message;
	}
};
const append = (tx: SqlTransaction, count: number): void => {
	for (let row = 0; row < count; row++)
		audit.append(tx, {
			id: newId(),
			at: 1,
			action: "hub.seed",
			actor: { kind: "hub", id: null },
			refs: { device: newId() },
		});
};
const headNow = (): AuditHead =>
	other.prepare("SELECT audit_seq,audit_head,audit_tag FROM audit_meta").get() as AuditHead;

/** Everything that can happen to the log between two checks, in a random order that a seed repeats. */
class History {
	#state: number;
	/** The change that is in the log now and shouldn't be, and how to take it back. */
	#repair: (() => void) | undefined;
	readonly seen = new Set<string>();
	readonly answers = new Set<string>();
	constructor(seed: number) {
		this.#state = seed;
	}
	pick(below: number): number {
		this.#state = (Math.imul(this.#state, 1_664_525) + 1_013_904_223) >>> 0;
		return Math.floor((this.#state / 2 ** 32) * below);
	}
	/** The chain that has checked rows before answers as one that has to read them all. */
	#compare(db: SqlReader, what: string): void {
		const fresh = new AuditChain(key),
			from = 1 + this.pick(12);
		try {
			const expected = outcome(() => fresh.verifyWhole(db)),
				inScope = this.pick(2) === 0;
			expect(
				outcome(() => audit.verify(db)),
				what,
			).toBe(expected);
			if (inScope)
				expect(
					outcome(() => audit.verifyScope(db)),
					what,
				).toBe(expected);
			this.answers.add(expected);
			// A segment check leaves the rows before it out, so it can only pass where that one does too.
			if (expected === "passes")
				expect(
					outcome(() => audit.verifySegment(db, from)),
					what,
				).toBe(outcome(() => fresh.verifySegment(db, from)));
		} finally {
			fresh.destroy();
		}
	}
	/** A step of the daily read fails only if a check of every row does, and ends only if that passes. */
	#part(db: SqlReader, what: string): void {
		const fresh = new AuditChain(key);
		let step = { rows: 0, more: false };
		try {
			const expected = outcome(() => fresh.verifyWhole(db)),
				actual = outcome(() => {
					step = audit.verifyStep(db);
				});
			if (actual !== "passes") expect(expected, `${what}, then a step`).not.toBe("passes");
			else if (step.rows && !step.more) expect(expected, `${what}, then a step`).toBe("passes");
			this.answers.add(step.rows ? "a step" : "no step");
		} finally {
			fresh.destroy();
		}
	}
	#outside(work: () => void, withoutTriggers = true): void {
		const triggers = other
			.prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger'")
			.all() as { sql: string }[];
		other.transaction(() => {
			if (withoutTriggers) for (const name of TRIGGERS) other.exec(`DROP TRIGGER ${name}`);
			work();
			if (withoutTriggers) for (const { sql } of triggers) other.exec(sql);
		})();
	}
	#row(last: number): AuditRow {
		return other
			.prepare(`SELECT ${COLUMNS} FROM audit_events WHERE seq=?`)
			.get(1 + this.pick(last)) as AuditRow;
	}
	#insert(row: AuditRow): void {
		other
			.prepare(`INSERT INTO audit_events(${COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?)`)
			.run(...COLUMNS.split(",").map((name) => row[name as keyof AuditRow]));
	}
	#place(run: (sql: string, values: (string | number)[]) => unknown, head: AuditHead): void {
		run("UPDATE audit_meta SET audit_seq=?,audit_head=?,audit_tag=?", [
			head.audit_seq,
			head.audit_head,
			head.audit_tag,
		]);
	}
	/** Another program changes, removes or adds a row, or moves the head. */
	#tamper(): string {
		const head = headNow(),
			row = this.#row(head.audit_seq),
			kind = ["change", "remove", "add", "head"][this.pick(4)] as string;
		if (kind === "change") {
			this.#outside(() =>
				other.prepare("UPDATE audit_events SET at=at+1 WHERE seq=?").run(row.seq),
			);
			this.#repair = () =>
				this.#outside(() =>
					other.prepare("UPDATE audit_events SET at=at-1 WHERE seq=?").run(row.seq),
				);
		} else if (kind === "remove") {
			this.#outside(() => other.prepare("DELETE FROM audit_events WHERE seq=?").run(row.seq));
			this.#repair = () => this.#outside(() => this.#insert(row));
		} else if (kind === "add") {
			const seq = this.pick(2) ? 0 : head.audit_seq + 1 + this.pick(3);
			this.#outside(() => this.#insert({ ...row, seq, id: newId() }), false);
			this.#repair = () =>
				this.#outside(() => other.prepare("DELETE FROM audit_events WHERE seq=?").run(seq));
		} else {
			this.#place((sql, values) => other.prepare(sql).run(...values), {
				...head,
				audit_seq: head.audit_seq + 1,
			});
			this.#repair = () => this.#place((sql, values) => other.prepare(sql).run(...values), head);
		}
		return `${kind} at ${row.seq} of ${head.audit_seq}`;
	}
	/** The store's own connection writes past the log, in a transaction that may be undone. */
	#forge(): string {
		const kind = ["row", "head", "surplus"][this.pick(3)] as string,
			kept = this.pick(2) === 0,
			head = headNow();
		const outcomeOfWrite = outcome(() =>
			f.store.write((tx) => {
				if (this.pick(2)) this.#compare(tx, `before a forged ${kind}`);
				if (kind === "row") appendForgedRow(tx, key);
				else if (kind === "head")
					tx.run("UPDATE audit_meta SET audit_seq=?", [Math.max(0, head.audit_seq - 1)]);
				else
					tx.run(`INSERT INTO audit_events VALUES(?,?,1,'hub.seed','hub',NULL,'{}','',?)`, [
						this.pick(2) ? -1 : head.audit_seq + 2,
						newId(),
						"cd".repeat(32),
					]);
				if (this.pick(2)) this.#compare(tx, `after a forged ${kind}`);
				if (!kept) throw new Error("undone");
			}),
		);
		expect(outcomeOfWrite).toBe(kept ? "passes" : "undone");
		if (kept)
			this.#repair = () => {
				this.#outside(() =>
					other.prepare("DELETE FROM audit_events WHERE seq<1 OR seq>?").run(head.audit_seq),
				);
				this.#place((sql, values) => other.prepare(sql).run(...values), head);
			};
		return `forged ${kind}, ${kept ? "kept" : "undone"}`;
	}
	#append(): string {
		const count = this.pick(4),
			kept = this.pick(3) > 0,
			check = this.pick(2) === 0;
		const result = outcome(() =>
			f.store.write((tx) => {
				if (this.pick(2)) this.#compare(tx, "before an append");
				append(tx, count);
				if (check) this.#compare(tx, "after an append");
				if (!kept) throw new Error("undone");
			}),
		);
		expect(result).toBe(kept ? "passes" : "undone");
		return `append ${count}, ${kept ? "kept" : "undone"}`;
	}
	step(): void {
		let what: string;
		if (this.#repair && this.pick(2)) {
			this.#repair();
			this.#repair = undefined;
			what = "repair";
		} else if (this.#repair) {
			what = "nothing";
		} else {
			const next = this.pick(10);
			if (next < 5) what = this.#append();
			else if (next < 7) what = this.#tamper();
			else if (next < 9) what = this.#forge();
			else {
				other.exec("INSERT OR REPLACE INTO test_rows VALUES('other',1)");
				what = "another commit";
			}
		}
		this.seen.add(what.split(/ at |,| \d/)[0] as string);
		// Some rows are still unread when the next event reaches the log.
		if (this.pick(4) === 0) return;
		if (this.pick(3) === 0) clock.mono += 2 * 60 * 60_000;
		if (this.pick(3) === 0) f.store.read((db) => this.#part(db, what));
		f.store.read((db) => {
			this.#compare(db, what);
			if (!this.#repair && this.pick(6) === 0) {
				what = `in one read: ${this.#tamper()}`;
				this.#compare(db, what);
			}
		});
	}
}

describe("a chain that leaves checked rows out", () => {
	it.each([1, 2, 3])("answers as one that reads every row (history %s)", (seed) => {
		const history = new History(seed);
		f.store.write((tx) => append(tx, 12));
		for (let step = 0; step < 200; step++) history.step();
		expect([...history.answers].sort()).toEqual([
			"Audit chain verification failed",
			"Audit head verification failed",
			"a step",
			"no step",
			"passes",
		]);
		expect([...history.seen].sort()).toEqual([
			"add",
			"another commit",
			"append",
			"change",
			"forged head",
			"forged row",
			"forged surplus",
			"head",
			"nothing",
			"remove",
			"repair",
		]);
	});
});
