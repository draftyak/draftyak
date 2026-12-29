import { spawn } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Stands in for an install: its first run starts a process of its own and hangs with it, the second
// fails, the third succeeds. Each leaves a file named by its number in the given folder.
const [folder] = process.argv.slice(2);
if (folder === undefined) {
	setTimeout(() => {}, 60_000);
} else {
	const run = readdirSync(folder).length + 1;
	const file = path.join(folder, String(run));
	if (run === 1) {
		const self = fileURLToPath(new URL("./stand-in-install.ts", import.meta.url));
		const child = spawn(process.execPath, [self], { stdio: "ignore" });
		writeFileSync(file, JSON.stringify([process.pid, child.pid]));
		setTimeout(() => {}, 60_000);
	} else {
		writeFileSync(file, String(process.env.STAND_IN));
		process.exitCode = run === 2 ? 3 : 0;
	}
}
