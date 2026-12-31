import Database from "better-sqlite3-multiple-ciphers";

export interface MadeStatement {
	readonly sql: string;
	readonly db: Database.Database;
	readonly statement: WeakRef<Database.Statement<unknown[]>>;
	uses: number;
}
export interface LibraryStatements {
	/** Every statement that prepare() made, in order. */
	readonly made: MadeStatement[];
	/** What pragma() was called with. It makes a statement of its own each time. */
	readonly pragmas: string[];
}

/**
 * Records the statements that the library makes. To be called in vi.hoisted(), before the store
 * loads: a prepare() that is replaced later sees every use, because the store keeps nothing then.
 */
export function watchLibrary(): LibraryStatements {
	const made: MadeStatement[] = [],
		pragmas: string[] = [],
		{ prepare, pragma } = Database.prototype;
	Database.prototype.prepare = function (this: Database.Database, sql: string) {
		const statement = (prepare<unknown[]>).call(this, sql),
			entry: MadeStatement = { sql, db: this, statement: new WeakRef(statement), uses: 0 };
		for (const how of ["get", "all", "run"] as const) {
			const use = statement[how] as (...bindings: unknown[]) => unknown;
			Object.assign(statement, {
				[how]: (...bindings: unknown[]) => {
					entry.uses++;
					return use.apply(statement, bindings);
				},
			});
		}
		made.push(entry);
		return statement;
	} as typeof prepare;
	Database.prototype.pragma = function (this: Database.Database, ...args) {
		pragmas.push(args[0]);
		return pragma.apply(this, args);
	};
	return { made, pragmas };
}
