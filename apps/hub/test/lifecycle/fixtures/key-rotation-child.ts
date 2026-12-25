import Database from "better-sqlite3-multiple-ciphers";
import { MasterKey } from "../../../src/kernel/master-key.ts";
import { nativeHubKeyRotation, openHubSession } from "../../../src/lifecycle/session.ts";

const WRITES: Readonly<Record<string, string>> = {
	audit: "INSERT INTO main.audit_events",
	chain: "INSERT INTO main.hub_identity_rotations",
	identity: "UPDATE main.hub_meta",
};
const [folder, nativeBinding, last] = process.argv.slice(2);
if (!folder || !nativeBinding || !last) throw new Error("Rotation fixture arguments missing");
const session = await openHubSession({
	folder,
	nativeBinding,
	masterKey: new MasterKey(Buffer.alloc(32, 0x0b)),
});
const rotation = nativeHubKeyRotation(session);
const prepared = await rotation.prepareSuccessor(session.identity);
// Ends this process right after the rotation's named write, before anything can commit it.
const { prepare } = Database.prototype;
Database.prototype.prepare = function (this: Database.Database, sql: string): Database.Statement {
	const statement = prepare.call(this, sql) as Database.Statement;
	const write = WRITES[last];
	if (write && sql.startsWith(write)) {
		const { run } = statement;
		statement.run = (...values: unknown[]): Database.RunResult => {
			const result = run.apply(statement, values);
			process.kill(process.pid, "SIGKILL");
			return result;
		};
	}
	return statement;
} as typeof prepare;
session.store.write((tx) =>
	rotation.commit(tx, prepared, { epoch: 0, actor: { kind: "cli", id: null } }),
);
if (last === "commit") process.kill(process.pid, "SIGKILL");
process.stdout.write("rotated\n");
