import Database from "better-sqlite3-multiple-ciphers";
import type { SqliteDatabase } from "./open.ts";

/** Enough for the different texts that the hub uses. Each kept statement takes about 10 KiB. */
export const MAX_KEPT_STATEMENTS: number = 512;

/** Without the methods whose settings would stay on a statement for its next use. */
export type KeptStatement = Pick<Database.Statement<unknown[]>, "all" | "get" | "readonly" | "run">;

const prepare = Database.prototype.prepare;

/**
 * The prepared statements of one connection by their texts. Only Node ends a statement, once nothing
 * refers to it any more, and until then it slows down every read. When there are too many, the one
 * that was used longest ago falls out.
 */
export class KeptStatements {
	readonly #db: SqliteDatabase;
	#kept = new Map<string, KeptStatement>();
	constructor(db: SqliteDatabase) {
		this.#db = db;
	}
	/**
	 * Runs the work with a statement for a text that holds no value. While it is in use, the same text
	 * gets a second one. After an error it isn't used again.
	 */
	use<T>(sql: string, work: (statement: KeptStatement) => T): T {
		// Whoever replaces prepare() sees every use.
		if (this.#db.prepare !== prepare) return work(this.#db.prepare(sql));
		const kept = this.#kept,
			statement = kept.get(sql) ?? this.#db.prepare(sql);
		kept.delete(sql);
		const result = work(statement);
		kept.delete(sql);
		kept.set(sql, statement);
		if (kept.size > MAX_KEPT_STATEMENTS) kept.delete(kept.keys().next().value as string);
		return result;
	}
	/** Lets go of them all. One that is in use isn't kept afterwards. */
	clear(): void {
		this.#kept = new Map();
	}
}
