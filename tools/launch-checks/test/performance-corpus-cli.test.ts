import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { generatePerformanceCorpusJsonl, PERFORMANCE_CORPUS_SIZE } from "../src/performance.ts";

const command = fileURLToPath(new URL("../src/performance-corpus-cli.ts", import.meta.url));

it("streams the complete canonical fixture to stdout", async () => {
	const child = spawn(process.execPath, [command], { stdio: ["ignore", "pipe", "pipe"] });
	const closed = once(child, "close");
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (data: string) => {
		stderr += data;
	});

	const actual = createHash("sha256");
	const output = async () => {
		for await (const chunk of child.stdout) actual.update(chunk);
	};
	const [, status] = await Promise.all([output(), closed]);

	const expected = createHash("sha256");
	let records = 0;
	for (const record of generatePerformanceCorpusJsonl()) {
		expected.update(record);
		records++;
	}
	expect(status).toEqual([0, null]);
	expect(stderr).toBe("");
	expect(records).toBe(PERFORMANCE_CORPUS_SIZE);
	expect(actual.digest("hex")).toBe(expected.digest("hex"));
});

it("shows help without emitting records and rejects unsupported arguments", () => {
	const help = spawnSync(process.execPath, [command, "--help"], { encoding: "utf8" });
	expect(help.error).toBeUndefined();
	expect(help.status).toBe(0);
	expect(help.stdout).toMatch(/^Usage: .*\n$/);
	expect(help.stderr).toBe("");

	const invalid = spawnSync(process.execPath, [command, "--count", "1"], { encoding: "utf8" });
	expect(invalid.error).toBeUndefined();
	expect(invalid.status).toBe(2);
	expect(invalid.stdout).toBe("");
	expect(invalid.stderr).toBe(help.stdout);
});
