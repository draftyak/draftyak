// Stands in for pnpm: notes its call, writes the test counts of a run and ends as the test asks.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const { log, endings } = JSON.parse(process.env.FAKE_PNPM);
const args = process.argv.slice(2);
const note = (entry) => appendFileSync(log, `${JSON.stringify(entry)}\n`);
const forever = () => setInterval(() => {}, 1000);

function run() {
	const [, name, , , script, ...files] = args;
	const { file = {}, report = {}, code = 0, git = [], litter, hang, kill } = endings[name] ?? {};
	const { DRAFTYAK_STRICT_SKIPS: strictSkips, DRAFTYAK_HUB_MAIL_TESTS: mailTests } = process.env;
	note({ args, strictSkips, mailTests });
	for (const command of git) execFileSync("git", command, { stdio: "ignore" });
	if (litter) writeFileSync(litter, "");
	if (kill) process.kill(process.pid, "SIGKILL");
	if (hang) {
		// As under pnpm, a shell stands between this process and the one that runs the tests.
		const tests = `"${process.execPath}" "${import.meta.filename}" hang`;
		spawn(tests, { shell: true, stdio: "ignore", windowsHide: true });
		forever();
		return;
	}
	const root = name.replace("@fixture", "apps");
	const counts = files.map((relative) => ({
		file: `${root}/${relative}`,
		state: "passed",
		errors: 0,
		passed: 2,
		failed: 0,
		skipped: 0,
		todo: 0,
		...file,
	}));
	writeFileSync(
		path.join(process.env.DRAFTYAK_TEST_COUNTS_DIR, "counts.json"),
		JSON.stringify({
			version: 1,
			tier: script === "test" ? "unit" : "heavy",
			optIn: false,
			root,
			reason: "passed",
			unhandledErrors: 0,
			files: counts,
			...report,
		}),
	);
	note({ ended: name });
	process.exitCode = code;
}

if (args[0] === "hang") {
	note({ pid: process.pid });
	forever();
} else run();
