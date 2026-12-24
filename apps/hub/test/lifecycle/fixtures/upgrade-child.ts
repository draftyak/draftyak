import Database from "better-sqlite3-multiple-ciphers";
import { MasterKey } from "../../../src/kernel/master-key.ts";
import { openHubSession } from "../../../src/lifecycle/session.ts";

const [folder, nativeBinding] = process.argv.slice(2);
if (!folder || !nativeBinding) throw new Error("Upgrade fixture arguments missing");
// Ends this process after the credentials upgrade has run its SQL and before it can commit.
const exec = Database.prototype.exec;
Database.prototype.exec = function (this: Database.Database, sql: string): Database.Database {
	const result = exec.call(this, sql);
	if (this.name !== ":memory:" && sql.includes("CREATE TABLE credentials_sealed"))
		process.kill(process.pid, "SIGKILL");
	return result;
};
await openHubSession({
	folder,
	nativeBinding,
	masterKey: new MasterKey(Buffer.alloc(32, 0x0b)),
});
process.stdout.write("opened\n");
