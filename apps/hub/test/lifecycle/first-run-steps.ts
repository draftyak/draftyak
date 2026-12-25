import { readFileSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { CONTENT_NAMESPACES, HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";

const NAMESPACES = Object.keys({ ...HUB_NAMESPACES, ...CONTENT_NAMESPACES });
const [FIRST, ...REST] = NAMESPACES;
const applying = (namespace: string): string[] => [
	`create _migrations_${namespace}`,
	`create _migrations_${namespace}_lock`,
	`insert _migrations_${namespace}_lock`,
	`insert _migrations_${namespace}`,
];

/** Until the last of these the database has no audit storage, so a later start makes it again. */
export const UNFINISHED_STEPS: readonly string[] = [
	"file",
	"auto_vacuum",
	"journal_mode",
	...applying("audit"),
];
export const LAST_STEP = "update hub_meta";
/** Everything that a first start makes durable, in this order. A new step belongs in this list. */
export const FIRST_RUN_STEPS: readonly string[] = [
	...UNFINISHED_STEPS,
	...REST.flatMap(applying),
	LAST_STEP,
];
if (FIRST !== "audit") throw new Error("The audit schema is no longer the first one");

type Method = (this: unknown, ...values: unknown[]) => unknown;
interface Statement {
	readonly source: string;
	readonly readonly: boolean;
	readonly database: Database.Database;
}
const WRITTEN =
	/^\s*(create|insert|update|delete|drop)\b.*?(?:table|into|update|from)\s+(?:if not exists\s+)?"?(?:main"?\.)?"?(\w+)/is;
const named = (sql: string): string => {
	const [, verb, table] = WRITTEN.exec(sql.replace(/^\s*update\s/i, "update update ")) ?? [];
	return `${verb?.toLowerCase()} ${table}`;
};

/**
 * Calls back right after each thing that a start makes durable in this database: the new file, every
 * setting that changes it, and every write, a transaction's by the last statement in it. Returns the
 * way back.
 */
export function watchDatabase(filename: string, reach: (step: string) => void): () => void {
	const undo: (() => void)[] = [];
	const wrap = (target: Record<string, Method>, name: string, make: (call: Method) => Method) => {
		const original = target[name] as Method;
		target[name] = make(original);
		undo.push(() => {
			target[name] = original;
		});
	};
	let created = false;
	let written = "";
	const run = (call: Method): Method =>
		function (...values) {
			const statement = this as Statement;
			const { database } = statement;
			if (database.name !== filename) return call.apply(this, values);
			const inside = database.inTransaction;
			const result = call.apply(this, values);
			if (!statement.readonly) written = named(statement.source);
			if (!database.inTransaction && (inside || !statement.readonly)) reach(written);
			return result;
		};
	const pragma = (call: Method): Method =>
		function (...values) {
			const database = this as Database.Database;
			const [setting = "", value] = String(values[0]).split(" = ");
			if (database.name !== filename) return call.apply(this, values);
			if (!created) {
				created = true;
				// Every copy of the native file has its own kind of statement, so this asks the database.
				wrap(Object.getPrototypeOf(database.prepare("SELECT 1")), "run", run);
				reach("file");
			}
			if (value === undefined) return call.apply(this, values);
			const before = readFileSync(filename);
			const result = call.apply(this, values);
			if (!before.equals(readFileSync(filename))) reach(setting);
			return result;
		};
	wrap(Database.prototype as unknown as Record<string, Method>, "pragma", pragma);
	return () => {
		for (const back of undo.toReversed()) back();
	};
}
