import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_STEP_ROWS, AUDIT_STEPS_EVERY_MS } from "../../src/audit/chain.ts";
import type { ExtensionLogEntry } from "../../src/extensions/registry.ts";
import { MAX_WAIT_MS } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MAINTENANCE_PAGES, MAINTENANCE_ROWS } from "../../src/lifecycle/maintenance.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";
import type { HubState } from "../../src/lifecycle/state.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import { nativeBinding, type SessionFixture, sessionFixture } from "./session-helpers.ts";

const HOUR = 60 * 60_000,
	DAY = 24 * HOUR,
	CHALLENGES = [
		"approval_challenges",
		"native_admin_challenges",
		"native_backup_challenges",
		"pair_confirm_operations",
		"pending_admin_operations",
	],
	ALL = ["audit", "snapshots", "challenges", "jobs", "texts", "space"].map(
		(name) => `maintenance.${name}`,
	);
let f: SessionFixture;
let clock: FakeClock;
let entries: ExtensionLogEntry[];
let lifecycle: { state: HubState };
let hub: HubSession;
beforeEach(async () => {
	f = sessionFixture();
	clock = new FakeClock();
	entries = [];
	// Not ready, so that a test can place its rows before the first step.
	lifecycle = { state: "opening" };
	hub = await f.open({ clock, lifecycle, log: (entry) => entries.push(entry) });
	await settle();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await f.remove();
});

/** Runs the loop until nothing is due; `each` runs in every pause. */
async function rest(each?: () => void): Promise<void> {
	for (let turn = 0; turn < 500; turn++) {
		await settle();
		each?.();
		const wait = clock.pending().at(-1);
		if (wait === undefined || wait.ms === MAX_WAIT_MS) return;
		clock.advance(wait.ms);
	}
	throw new Error("The loop found no rest");
}
async function ready(each?: () => void): Promise<void> {
	lifecycle.state = "ready";
	clock.advance(MAX_WAIT_MS);
	await rest(each);
}
const actions = (): string[] => entries.splice(0).map(({ action }) => action);
/** Another connection without the hub's constraints, for rows that only their age matters of. */
function outside<T>(work: (db: Database.Database) => T): T {
	const master = f.key(),
		key = master.derive("db"),
		db = new Database(f.database, { nativeBinding });
	try {
		db.pragma("cipher='chacha20'");
		db.key(key);
		db.pragma("foreign_keys=OFF");
		db.pragma("ignore_check_constraints=ON");
		return work(db);
	} finally {
		key.fill(0);
		master.destroy();
		db.close();
	}
}
/** Adds a row, with a value for each column that the test does not name. */
function add(db: Database.Database, table: string, values: Record<string, unknown>): string {
	const id = newId(),
		row: Record<string, unknown> = {};
	for (const column of db.pragma(`table_info(${table})`) as {
		name: string;
		type: string;
		notnull: number;
	}[])
		if (column.notnull && column.name !== "seq")
			row[column.name] =
				column.type === "INTEGER" ? 1 : column.type === "BLOB" ? Buffer.alloc(1) : newId();
	Object.assign(row, { id }, values);
	const names = Object.keys(row);
	db.prepare(
		`INSERT INTO ${table}(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`,
	).run(Object.values(row));
	return id;
}
const ids = (table: string): string[] =>
	outside((db) => db.prepare(`SELECT id FROM ${table}`).pluck().all() as string[]).sort();
const oldJobs = (count: number): void =>
	outside((db) =>
		db.transaction(() => {
			for (let index = 0; index < count; index++)
				add(db, "jobs", { state: "SUCCEEDED", created_at: clock.wall - 9 * DAY });
		})(),
	);

/** Texts of 40,000 characters that wait for their way out of the search index. */
const removedTexts = (count: number): void =>
	outside((db) => {
		const insert = db.prepare("INSERT INTO content_parsed_removed VALUES(?,?,'DYTEST','','',?)");
		for (let seq = 1; seq <= count; seq++) insert.run(seq, newId(), "word ".repeat(8000));
		db.exec("INSERT INTO content_parsed_fts(content_parsed_fts) VALUES('rebuild')");
	});

describe("daily maintenance of an unlocked hub", () => {
	it("does every task once the hub is ready, then not before the next day", async () => {
		await rest();
		clock.advance(HOUR);
		await rest();
		expect(actions()).toEqual([]);
		await ready();
		expect(actions()).toEqual(ALL);
		clock.advance(AUDIT_STEPS_EVERY_MS - HOUR);
		await rest();
		expect(actions()).toEqual([]);
		lifecycle.state = "maintenance";
		clock.advance(HOUR);
		await rest();
		expect(actions()).toEqual([]);
		await ready();
		expect(actions()).toEqual(ALL);
	});
	it("removes challenges a day after they expire, but none that an approval names", async () => {
		const kept: Record<string, string[]> = {};
		outside((db) => {
			for (const table of CHALLENGES) {
				const settled = table === "pair_confirm_operations" ? "used_at" : "consumed_at",
					row = (values: Record<string, unknown>): string => add(db, table, values);
				row({ expires_at: clock.wall - DAY - HOUR });
				row({ expires_at: clock.wall - DAY - HOUR, [settled]: 5 });
				kept[table] = [
					row({ expires_at: clock.wall + 1 }),
					row({ expires_at: clock.wall - DAY + HOUR, [settled]: 5 }),
				];
			}
			const named = add(db, "approval_challenges", { expires_at: 5, consumed_at: 5 });
			kept.approval_challenges?.push(named);
			kept.approvals = [add(db, "approvals", { challenge_id: named })];
		});
		await ready();
		for (const [table, left] of Object.entries(kept))
			expect(ids(table), table).toEqual(left.sort());
		expect(entries[2]).toEqual({
			module: "hub",
			level: "info",
			action: "maintenance.challenges",
			refs: { count: "10" },
		});
	});
	it("removes finished jobs after a week, but none that a scan names", async () => {
		const old = { created_at: clock.wall - 9 * DAY, next_at: clock.wall - 8 * DAY },
			kept = outside((db) => {
				for (const state of ["SUCCEEDED", "FAILED", "CANCELLED"])
					add(db, "jobs", { ...old, state });
				const scanned = add(db, "jobs", { ...old, state: "SUCCEEDED" });
				add(db, "sync_scans", { job_id: scanned });
				return [
					scanned,
					add(db, "jobs", { ...old, state: "SUCCEEDED", next_at: clock.wall - 6 * DAY }),
					add(db, "jobs", { ...old, state: "PENDING" }),
					add(db, "jobs", { ...old, state: "RUNNING" }),
				];
			});
		await ready();
		expect(ids("jobs")).toEqual(kept.sort());
		expect(entries[3]?.refs).toEqual({ count: "3" });
	});
	it("clears a large backlog page by page, with other work in between", async () => {
		oldJobs(2 * MAINTENANCE_ROWS + 1);
		hub.store.write((tx) => {
			for (let index = 0; index <= AUDIT_STEP_ROWS; index++)
				hub.audit.append(tx, {
					id: newId(),
					at: 1,
					action: "hub.seed",
					actor: { kind: "hub", id: null },
					refs: {},
				});
		});
		outside((db) => {
			db.exec("CREATE TABLE spare(body BLOB) STRICT");
			const insert = db.prepare("INSERT INTO spare VALUES(zeroblob(1000000))");
			for (let index = 0; index < 3; index++) insert.run();
			db.exec("DROP TABLE spare");
		});
		const seen = { jobs: new Set<number>(), pages: new Set<number>() },
			look = (): void => {
				const { n } = hub.store.read((db) =>
					db.get<{ n: number }>("SELECT count(*) AS n FROM main.jobs"),
				) as { n: number };
				seen.jobs.add(n);
				seen.pages.add(outside((db) => db.pragma("freelist_count", { simple: true }) as number));
			};
		await ready(look);
		expect([...seen.jobs]).toEqual([2 * MAINTENANCE_ROWS + 1, MAINTENANCE_ROWS + 1, 1, 0]);
		const free = [...seen.pages],
			most = Math.max(...free);
		expect(most).toBeGreaterThan(2 * MAINTENANCE_PAGES);
		expect(free.slice(free.indexOf(most))).toEqual([
			most,
			most - MAINTENANCE_PAGES,
			most - 2 * MAINTENANCE_PAGES,
			0,
		]);
		expect(entries.map(({ refs }) => refs.count)).toEqual([
			String(
				hub.store.read((db) => db.get<{ n: number }>("SELECT audit_seq AS n FROM audit_meta"))?.n,
			),
			"0",
			"0",
			String(2 * MAINTENANCE_ROWS + 1),
			"0",
			String(most),
		]);
	});
	it("leaves a checked audit log, of which the next check reads only the last entry", async () => {
		hub.store.write((tx) => {
			for (let index = 0; index < 3; index++)
				hub.audit.append(tx, {
					id: newId(),
					at: 1,
					action: "hub.seed",
					actor: { kind: "hub", id: null },
					refs: {},
				});
		});
		outside((db) => {
			db.exec("CREATE TABLE spare(body BLOB) STRICT");
			db.exec("INSERT INTO spare VALUES(zeroblob(1000000))");
			db.exec("DROP TABLE spare");
		});
		await ready();
		const space = entries.find(({ action }) => action === "maintenance.space");
		expect(Number(space?.refs.count)).toBeGreaterThan(100);
		const prepare = vi.spyOn(Database.prototype, "prepare");
		hub.store.read((db) => hub.audit.verify(db));
		// Only the chain's own row queries qualify the seq column with its table.
		const reads = prepare.mock.calls.filter(([sql]) => sql.includes("main.audit_events.seq"));
		expect(reads).toEqual([[expect.stringMatching(/ WHERE main\.audit_events\.seq=\?$/)]]);
	});
	it("takes the texts of deleted mails out of the search index in short steps", async () => {
		removedTexts(8);
		const left = (table: string): number =>
			hub.store.read((db) => db.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`))?.n ??
			-1;
		const seen = new Set<number>();
		await ready(() => seen.add(left("content_parsed_removed")));
		expect([...seen]).toEqual([8, 5, 2, 0]);
		expect(left("content_parsed_fts_docsize")).toBe(0);
		expect(entries[4]).toEqual({
			module: "hub",
			level: "info",
			action: "maintenance.texts",
			refs: { count: "8" },
		});
	});
	it("changes no table but those of challenges, jobs and deleted texts", async () => {
		oldJobs(1);
		removedTexts(1);
		const prepare = Database.prototype.prepare,
			changed = new Set<string>();
		vi.spyOn(Database.prototype, "prepare").mockImplementation(function (
			this: Database.Database,
			sql,
		) {
			const table = /\b(?:DELETE\s+FROM|UPDATE|INTO)\s+(\S+?)[\s(]/i.exec(sql)?.[1];
			if (table) changed.add(table);
			return (prepare<unknown[]>).call(this, sql);
		});
		await ready();
		expect(actions()).toEqual(ALL);
		expect([...changed].sort()).toEqual(
			[...CHALLENGES, "jobs", "content_parsed_removed"].map((t) => `main.${t}`).sort(),
		);
	});
	it("deletes nothing early when the wall clock is set back", async () => {
		oldJobs(1);
		const challenge = outside((db) =>
			add(db, "approval_challenges", { expires_at: clock.wall - DAY - HOUR }),
		);
		clock.wall -= 10 * DAY;
		await ready();
		expect(actions()).toEqual(ALL);
		expect(ids("jobs")).toHaveLength(1);
		expect(ids("approval_challenges")).toEqual([challenge]);
		clock.wall += 10 * DAY;
		clock.advance(DAY);
		await rest();
		expect(ids("jobs")).toEqual([]);
		expect(ids("approval_challenges")).toEqual([]);
	});
	it("goes on after a task that fails, and tries that one again the next day", async () => {
		oldJobs(1);
		const expire = vi.spyOn(hub.store, "expireSnapshots").mockImplementation(() => {
			throw new Error("DYTEST-PRIVATE-DETAIL");
		});
		await ready();
		expect(ids("jobs")).toEqual([]);
		expect(entries[1]).toEqual({
			module: "hub",
			level: "warn",
			action: "maintenance.snapshots_failed",
			refs: {},
		});
		expect(actions()).toEqual(ALL.with(1, "maintenance.snapshots_failed"));
		expire.mockRestore();
		clock.advance(DAY);
		await rest();
		expect(actions()).toEqual(ALL);
	});
	it("reports a damaged audit log, which every later check then refuses too", async () => {
		await ready();
		hub.store.write((tx) =>
			hub.audit.append(tx, {
				id: newId(),
				at: 1,
				action: "hub.seed",
				actor: { kind: "hub", id: null },
				refs: {},
			}),
		);
		outside((db) => db.exec("DROP TRIGGER audit_no_update"));
		const check = (): void => hub.store.read((db) => hub.audit.verify(db));
		check();
		hub.store.write((tx) => tx.run("UPDATE main.audit_events SET at=at+1 WHERE seq=1"));
		actions();
		clock.advance(DAY);
		await rest();
		expect(actions()).toEqual(ALL.with(0, "maintenance.audit_failed"));
		expect(check).toThrow("Audit chain verification failed");
	});
	it("stops between two steps when the session closes, and leaves no timer", async () => {
		oldJobs(2 * MAINTENANCE_ROWS);
		lifecycle.state = "ready";
		clock.advance(MAX_WAIT_MS);
		for (let turn = 0; turn < 100 && ids("jobs").length > MAINTENANCE_ROWS; turn++) {
			await settle();
			clock.advance(clock.last().ms);
		}
		await hub.close();
		clock.advance(DAY);
		await settle();
		expect(ids("jobs")).toHaveLength(MAINTENANCE_ROWS);
		expect(actions()).toEqual(ALL.slice(0, 3));
		expect(clock.pending()).toEqual([]);
	});
	it("finishes the step in which the session closes, and starts no other", async () => {
		oldJobs(1);
		let closing: Promise<void> | undefined;
		vi.spyOn(hub.store, "expireSnapshots").mockImplementation(() => {
			closing = hub.close();
			return 0;
		});
		await ready();
		await expect(closing).resolves.toBeUndefined();
		expect(actions()).toEqual(ALL.slice(0, 2));
		expect(ids("jobs")).toHaveLength(1);
		expect(clock.pending()).toEqual([]);
	});
	it("survives a log that throws, and runs only in a session with a lifecycle", async () => {
		await hub.close();
		const log = vi.fn(() => {
			throw new Error("DYTEST-PRIVATE-DETAIL");
		});
		lifecycle.state = "ready";
		hub = await f.open({ clock, lifecycle, log });
		await rest();
		expect(log).toHaveBeenCalledTimes(ALL.length);
		await hub.close();
		hub = await f.open({ clock, log });
		await rest();
		expect(clock.pending()).toEqual([]);
		expect(log).toHaveBeenCalledTimes(ALL.length);
	});
});
