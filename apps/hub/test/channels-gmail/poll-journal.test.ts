import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	compareAndSwapGmailPollJournal,
	createGmailPollJournal,
	GmailPollJournalError,
	type GmailPollJournalKey,
	type GmailPollJournalSql,
	type GmailPollJournalSqlValue,
	readGmailPollJournal,
} from "../../src/channels/gmail/poll-journal.ts";
import {
	createGmailPollingState,
	type GmailPollingSnapshot,
} from "../../src/channels/gmail/polling.ts";
import { encodeGmailPollingPayload } from "../../src/channels/gmail/polling-codec.ts";

const migration = readFileSync(
	new URL(
		"../../src/channels/gmail/poll-journal-migrations/0001_poll_journal.sql",
		import.meta.url,
	),
	"utf8",
);
const key: GmailPollJournalKey = Object.freeze({
	accountId: "0000000000000000000000000A",
	generation: 3,
	pluginInstanceId: "0000000000000000000000000P",
	ownerEpoch: 7,
	mode: "full",
});
const otherId = "0000000000000000000000000B";
const invalidMessage = "Invalid Gmail poll journal input";
const fixtures = new Set<DatabaseSync>();

interface Fixture {
	readonly db: DatabaseSync;
	readonly sql: GmailPollJournalSql;
	readonly queries: string[];
}

function port(db: DatabaseSync, queries: string[]): GmailPollJournalSql {
	return Object.freeze({
		get(text: string, parameters: readonly GmailPollJournalSqlValue[] = []): unknown {
			queries.push(text);
			return db.prepare(text).get(...parameters);
		},
		run(
			text: string,
			parameters: readonly GmailPollJournalSqlValue[] = [],
		): Readonly<{ changes: number }> {
			queries.push(text);
			const result = db.prepare(text).run(...parameters);
			const changes = Number(result.changes);
			if (!Number.isSafeInteger(changes) || changes < 0) {
				throw new Error("SQL changes out of range");
			}
			return Object.freeze({ changes });
		},
	});
}

/** Genuine ordinary SQLite DATA, without a native store, scope or account grant. */
function fixture(): Fixture {
	const db = new DatabaseSync(":memory:", {
		allowExtension: false,
		enableForeignKeyConstraints: true,
		enableDoubleQuotedStringLiterals: false,
	});
	fixtures.add(db);
	db.exec("PRAGMA temp_store = MEMORY");
	expect(db.prepare("PRAGMA temp_store").get()).toMatchObject({ temp_store: 2 });
	expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
	db.exec(migration);
	const queries: string[] = [];
	return { db, queries, sql: port(db, queries) };
}

function waiting(revision: number, nextDueMs = 30_000): GmailPollingSnapshot {
	return { version: 1, revision, attempt: 0, phase: "waiting", nextDueMs };
}

function encoded(state: GmailPollingSnapshot): string {
	return encodeGmailPollingPayload(state, state.revision);
}

function unrecordable(revision: number): GmailPollingSnapshot[] {
	const state = waiting(revision);
	const values: unknown[] = [
		"Subject: dytest private subject",
		encoded(state),
		{ ...state, subject: "dytest private subject" },
		{ ...state, refreshToken: "dytest-refresh-credential" },
		{ ...state, nextDueMs: "dytest private subject" },
		{ version: 1, revision, attempt: 0, phase: "stopped", reason: "dytest private reason" },
		[state],
		null,
	];
	return values as GmailPollingSnapshot[];
}

function rows(db: DatabaseSync): unknown[] {
	return db
		.prepare(`SELECT * FROM gmail_poll_journal
 ORDER BY account_id, generation, plugin_instance_id, owner_epoch, mode`)
		.all();
}

function expectJournalError(action: () => unknown, code: GmailPollJournalError["code"]): void {
	try {
		action();
		throw new Error("Expected journal refusal");
	} catch (caught) {
		expect(caught).toBeInstanceOf(GmailPollJournalError);
		if (!(caught instanceof GmailPollJournalError)) throw caught;
		expect(caught.code).toBe(code);
		expect(caught.message).toBe("Gmail poll journal operation failed");
		expect(Object.hasOwn(caught, "cause")).toBe(false);
		expect(Object.isFrozen(caught)).toBe(true);
	}
}

afterEach(() => {
	for (const db of fixtures) {
		db.close();
		expect(db.isOpen).toBe(false);
		fixtures.delete(db);
	}
});

describe("Gmail polling SQL journal DATA", () => {
	it("targets main when an identical TEMP journal shadows it", () => {
		const { sql, db } = fixture();
		const columns =
			"(account_id, generation, plugin_instance_id, owner_epoch, mode, format_version, revision, payload)";
		const values = [
			key.accountId,
			key.generation,
			key.pluginInstanceId,
			key.ownerEpoch,
			key.mode,
			1,
			0,
		];
		db.prepare(
			`INSERT INTO main.gmail_poll_journal ${columns} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(...values, encoded(waiting(0, 40_000)));
		const shadow = migration.replace(
			/^CREATE TABLE (?:main\.)?gmail_poll_journal\b/,
			"CREATE TEMP TABLE gmail_poll_journal",
		);
		expect(shadow).not.toBe(migration);
		db.exec(shadow);
		db.prepare(
			`INSERT INTO temp.gmail_poll_journal ${columns} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(...values, encoded(waiting(0, 50_000)));
		const tempBefore = db
			.prepare("SELECT * FROM temp.gmail_poll_journal ORDER BY account_id")
			.all();

		expect(readGmailPollJournal(sql, key)).toMatchObject({
			revision: 0,
			snapshot: waiting(0, 40_000),
		});
		const newKey = { ...key, accountId: otherId };
		expect(createGmailPollJournal(sql, newKey, waiting(0, 60_000))).toEqual({
			kind: "written",
			revision: 0,
		});
		expect(
			db
				.prepare("SELECT revision, payload FROM main.gmail_poll_journal WHERE account_id = ?")
				.get(newKey.accountId),
		).toMatchObject({ revision: 0, payload: encoded(waiting(0, 60_000)) });
		expect(
			db
				.prepare("SELECT * FROM temp.gmail_poll_journal WHERE account_id = ?")
				.get(newKey.accountId),
		).toBeUndefined();

		expect(compareAndSwapGmailPollJournal(sql, key, 0, waiting(1, 70_000))).toEqual({
			kind: "written",
			revision: 1,
		});
		expect(
			db
				.prepare("SELECT revision, payload FROM main.gmail_poll_journal WHERE account_id = ?")
				.get(key.accountId),
		).toMatchObject({ revision: 1, payload: encoded(waiting(1, 70_000)) });
		expect(db.prepare("SELECT * FROM temp.gmail_poll_journal ORDER BY account_id").all()).toEqual(
			tempBefore,
		);
	});

	it("creates revision zero as canonical polling state and restores a frozen copy", () => {
		const { sql, db } = fixture();
		const initial = createGmailPollingState(1000, 200_000);
		const result = createGmailPollJournal(sql, key, initial);
		expect(result).toEqual({ kind: "written", revision: 0 });
		expect(Object.isFrozen(result)).toBe(true);
		expect(rows(db)).toMatchObject([
			{
				format_version: 1,
				revision: 0,
				payload:
					'{"version":1,"revision":0,"attempt":0,"deliverByMs":200000,"phase":"waiting","nextDueMs":31000}',
			},
		]);
		const read = readGmailPollJournal(sql, key);
		expect(read).toEqual({ formatVersion: 1, key, revision: 0, snapshot: initial });
		expect(Object.isFrozen(read)).toBe(true);
		expect(Object.isFrozen(read?.key)).toBe(true);
		expect(Object.isFrozen(read?.snapshot)).toBe(true);
		expect(read?.key).not.toBe(key);
		expect(read?.snapshot).not.toBe(initial);
	});

	it("refuses mail content, credentials and extra members before SQL", () => {
		const { sql, db, queries } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		const calls = queries.length;
		const newKey = { ...key, accountId: otherId };
		for (const value of unrecordable(0)) {
			expect(() => createGmailPollJournal(sql, newKey, value)).toThrowError(
				new TypeError(invalidMessage),
			);
		}
		for (const value of unrecordable(1)) {
			expect(() => compareAndSwapGmailPollJournal(sql, key, 0, value)).toThrowError(
				new TypeError(invalidMessage),
			);
		}
		expect(queries).toHaveLength(calls);
		expect(rows(db)).toEqual(before);
	});

	it("refuses a state recorded for another revision before SQL", () => {
		const { sql, db, queries } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		const calls = queries.length;
		expect(() =>
			createGmailPollJournal(sql, { ...key, accountId: otherId }, waiting(1)),
		).toThrowError(new TypeError(invalidMessage));
		for (const next of [waiting(0), waiting(2)]) {
			expect(() => compareAndSwapGmailPollJournal(sql, key, 0, next)).toThrowError(
				new TypeError(invalidMessage),
			);
		}
		expect(queries).toHaveLength(calls);
		expect(rows(db)).toEqual(before);
	});

	it("never replaces an existing row on duplicate create", () => {
		const { sql, db } = fixture();
		createGmailPollJournal(sql, key, waiting(0, 200_000));
		const before = rows(db);
		const conflict = createGmailPollJournal(sql, key, waiting(0, 999_999));
		expect(conflict).toEqual({ kind: "conflict" });
		expect(Object.isFrozen(conflict)).toBe(true);
		expect(rows(db)).toEqual(before);
	});

	it("allows exactly one competing CAS and preserves every field after stale proposals in either order", () => {
		for (const [first, second] of [
			[waiting(5, 40_000), waiting(5, 50_000)],
			[waiting(5, 50_000), waiting(5, 40_000)],
		] as const) {
			const { sql, db } = fixture();
			createGmailPollJournal(sql, key, waiting(0));
			for (let revision = 0; revision < 4; revision++) {
				expect(compareAndSwapGmailPollJournal(sql, key, revision, waiting(revision + 1))).toEqual({
					kind: "written",
					revision: revision + 1,
				});
			}
			expect(compareAndSwapGmailPollJournal(sql, key, 4, first)).toEqual({
				kind: "written",
				revision: 5,
			});
			const before = rows(db);
			expect(compareAndSwapGmailPollJournal(sql, key, 4, second)).toEqual({
				kind: "conflict",
			});
			expect(compareAndSwapGmailPollJournal(sql, key, 0, waiting(1))).toEqual({
				kind: "conflict",
			});
			expect(rows(db)).toEqual(before);
			expect(readGmailPollJournal(sql, key)).toMatchObject({
				revision: 5,
				snapshot: first,
			});
		}
	});

	it("separates every account key field and never updates a neighboring row", () => {
		const { sql, db } = fixture();
		const keys: GmailPollJournalKey[] = [
			key,
			{ ...key, accountId: otherId },
			{ ...key, generation: 4 },
			{ ...key, pluginInstanceId: otherId },
			{ ...key, ownerEpoch: 8 },
			{ ...key, mode: "read_only" },
		];
		for (const [ordinal, value] of keys.entries()) {
			expect(createGmailPollJournal(sql, value, waiting(0, 40_000 + ordinal))).toEqual({
				kind: "written",
				revision: 0,
			});
		}
		expect(compareAndSwapGmailPollJournal(sql, key, 0, waiting(1, 50_000))).toEqual({
			kind: "written",
			revision: 1,
		});
		for (const [ordinal, value] of keys.entries()) {
			expect(readGmailPollJournal(sql, value)).toEqual({
				formatVersion: 1,
				key: value,
				revision: ordinal === 0 ? 1 : 0,
				snapshot: ordinal === 0 ? waiting(1, 50_000) : waiting(0, 40_000 + ordinal),
			});
		}
		expect(rows(db)).toHaveLength(6);
	});

	it("accepts only the hub's own ids as key text, without normalization or SQL", () => {
		const { sql, db, queries } = fixture();
		for (const id of [
			"",
			"dytest@example.invalid",
			"dytest-refresh-credential-1",
			"x' OR 1=1 --",
			key.accountId.toLowerCase(),
			` ${key.accountId}`,
			key.accountId.slice(1),
			`0${key.accountId}`,
			`8${key.accountId.slice(1)}`,
			`${key.accountId.slice(0, 25)}\0`,
			`${key.accountId.slice(0, 25)}\ud800`,
		]) {
			for (const field of ["accountId", "pluginInstanceId"]) {
				const value = { ...key, [field]: id };
				for (const action of [
					() => readGmailPollJournal(sql, value),
					() => createGmailPollJournal(sql, value, waiting(0)),
					() => compareAndSwapGmailPollJournal(sql, value, 0, waiting(1)),
				]) {
					expect(action).toThrowError(new TypeError(invalidMessage));
				}
			}
		}
		expect(queries).toEqual([]);
		expect(rows(db)).toEqual([]);
	});

	it("returns absence/conflict without inventing or installing a missing row", () => {
		const { sql, db } = fixture();
		expect(readGmailPollJournal(sql, key)).toBeUndefined();
		expect(compareAndSwapGmailPollJournal(sql, key, 0, waiting(1))).toEqual({ kind: "conflict" });
		expect(rows(db)).toEqual([]);
	});

	it("re-reads stored state through a fresh caller port without resetting its revision or due time", () => {
		const { sql, db } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		compareAndSwapGmailPollJournal(sql, key, 0, waiting(1, 250_000));
		const before = rows(db);
		const fresh = port(db, []);
		expect(readGmailPollJournal(fresh, key)).toEqual({
			formatVersion: 1,
			key,
			revision: 1,
			snapshot: waiting(1, 250_000),
		});
		expect(createGmailPollJournal(fresh, key, waiting(0))).toEqual({ kind: "conflict" });
		expect(rows(db)).toEqual(before);
	});

	it("leaves commit and rollback to the real outer ordinary SQL transaction", () => {
		const { sql, db, queries } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		const marker = new Error("deliberate outer rollback");
		db.exec("BEGIN IMMEDIATE");
		try {
			createGmailPollJournal(sql, { ...key, accountId: otherId }, waiting(0));
			compareAndSwapGmailPollJournal(sql, key, 0, waiting(1));
			throw marker;
		} catch (caught) {
			db.exec("ROLLBACK");
			expect(caught).toBe(marker);
		}
		expect(rows(db)).toEqual(before);
		expect(queries.every((query) => /^(SELECT|INSERT|UPDATE)\b/.test(query))).toBe(true);
	});

	it("checks revision overflow before SQL and supports the maximum exact stored revision", () => {
		const { sql, db, queries } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const last = Number.MAX_SAFE_INTEGER - 1;
		db.prepare("UPDATE gmail_poll_journal SET revision = ?, payload = ?").run(
			last,
			encoded(waiting(last)),
		);
		expect(
			compareAndSwapGmailPollJournal(sql, key, last, waiting(Number.MAX_SAFE_INTEGER)),
		).toEqual({
			kind: "written",
			revision: Number.MAX_SAFE_INTEGER,
		});
		const before = rows(db);
		const calls = queries.length;
		for (const revision of [
			Number.MAX_SAFE_INTEGER,
			Number.MAX_SAFE_INTEGER + 1,
			-1,
			0.5,
			NaN,
			Infinity,
			"1",
		]) {
			expect(() =>
				compareAndSwapGmailPollJournal(sql, key, revision as number, waiting(0)),
			).toThrowError(new TypeError(invalidMessage));
		}
		expect(queries).toHaveLength(calls);
		expect(rows(db)).toEqual(before);
	});

	it("rejects malformed key DATA without coercion or writes", () => {
		const { sql, db, queries } = fixture();
		for (const value of [
			null,
			[],
			{},
			{ ...key, generation: "3" },
			{ ...key, generation: 0 },
			{ ...key, generation: -1 },
			{ ...key, generation: Number.MAX_SAFE_INTEGER + 1 },
			{ ...key, ownerEpoch: 0.5 },
			{ ...key, ownerEpoch: NaN },
			{ ...key, mode: "readonly" },
			{ ...key, extra: true },
		]) {
			expect(() =>
				createGmailPollJournal(sql, value as GmailPollJournalKey, waiting(0)),
			).toThrowError(new TypeError(invalidMessage));
		}
		expect(queries).toEqual([]);
		expect(rows(db)).toEqual([]);
	});

	it("enforces STRICT schema bounds and uniqueness without disabling constraints", () => {
		const { sql, db } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		for (const [column, value] of [
			["format_version", 2],
			["revision", -1],
			["revision", 0.5],
			["revision", Number.MAX_SAFE_INTEGER + 1],
			["generation", 0],
			["generation", -1],
			["owner_epoch", -1],
			["mode", "other"],
			["payload", ""],
			["payload", "x".repeat(16_385)],
			["payload", new Uint8Array([1])],
			["account_id", "dytest@example.invalid"],
			["account_id", "\u00e9".repeat(26)],
			["account_id", `${"0".repeat(25)}\0`],
			["plugin_instance_id", "0".repeat(25)],
			["plugin_instance_id", "0".repeat(27)],
			["plugin_instance_id", `${"0".repeat(25)}\0`],
		] as const) {
			// Column names are a fixed test-owned list, never runtime journal input.
			expect(() => db.prepare(`UPDATE gmail_poll_journal SET ${column} = ?`).run(value)).toThrow();
			expect(rows(db)).toEqual(before);
		}
		expect(() =>
			db.exec("INSERT INTO gmail_poll_journal SELECT * FROM gmail_poll_journal"),
		).toThrow();
		expect(rows(db)).toEqual(before);
	});

	it("refuses corrupt SQL DATA observations before CAS instead of repairing or resetting a row", () => {
		const { sql, db } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		for (const patch of [
			{ formatVersion: 2 },
			{ revision: -1 },
			{ revision: "0" },
			{ revision: Number.MAX_SAFE_INTEGER + 1 },
			{ payload: null },
			{ payload: "" },
			{ payload: "x".repeat(16_385) },
			{ payload: "dytest private subject" },
			{ payload: encoded(waiting(1)) },
			{ payload: ` ${encoded(waiting(0))}` },
			{ payload: JSON.stringify({ ...waiting(0), subject: "dytest private subject" }) },
			{ accountId: otherId },
			{ accountId: "dytest@example.invalid" },
			{ extra: true },
		]) {
			let writes = 0;
			const observed: GmailPollJournalSql = {
				get(query, values) {
					return { ...(sql.get(query, values) as object), ...patch };
				},
				run(query, values) {
					writes++;
					return sql.run(query, values);
				},
			};
			expectJournalError(
				() => compareAndSwapGmailPollJournal(observed, key, 0, waiting(1)),
				"invalid-row",
			);
			expectJournalError(() => readGmailPollJournal(observed, key), "invalid-row");
			expect(writes).toBe(0);
			expect(rows(db)).toEqual(before);
		}
	});

	it("sanitizes driver exceptions and leaves outer rollback available", () => {
		const { sql, db } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		const driverError = new Error("private-driver-value-and-binding");
		for (const failAt of ["get", "run"] as const) {
			const faulty: GmailPollJournalSql = {
				get(query, values) {
					if (failAt === "get") throw driverError;
					return sql.get(query, values);
				},
				run(query, values) {
					if (failAt === "run") throw driverError;
					return sql.run(query, values);
				},
			};
			db.exec("BEGIN IMMEDIATE");
			try {
				createGmailPollJournal(sql, { ...key, accountId: otherId }, waiting(0));
				expectJournalError(
					() => compareAndSwapGmailPollJournal(faulty, key, 0, waiting(1)),
					"sql-failure",
				);
			} finally {
				db.exec("ROLLBACK");
			}
			expect(rows(db)).toEqual(before);
		}
	});

	it("rejects non-0-or-1 SQL changes and an insert refusal without a conflicting row", () => {
		const { sql, db } = fixture();
		createGmailPollJournal(sql, key, waiting(0));
		const before = rows(db);
		for (const changes of [2, -1, 0.5, NaN, Infinity, "1", 1n, null]) {
			const faulty: GmailPollJournalSql = {
				get: sql.get,
				run: () => ({ changes }) as { changes: number },
			};
			expectJournalError(
				() => compareAndSwapGmailPollJournal(faulty, key, 0, waiting(1)),
				"invalid-result",
			);
			expect(rows(db)).toEqual(before);
		}
		const refused: GmailPollJournalSql = { get: sql.get, run: () => ({ changes: 0 }) };
		expectJournalError(
			() => createGmailPollJournal(refused, { ...key, accountId: otherId }, waiting(0)),
			"invalid-result",
		);
		expect(rows(db)).toEqual(before);
	});
});
