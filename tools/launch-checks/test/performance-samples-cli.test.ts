import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../src/performance-samples-cli.ts", import.meta.url));

function run(input: string, ...args: string[]) {
	const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", input });
	if (result.error) throw result.error;
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("offline performance sample summary", () => {
	it("reports nearest-rank p95 and accepts a sample set below budget", () => {
		const samples = [900, ...Array<number>(18).fill(10), 12.5];
		const result = run(JSON.stringify(samples));
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toEqual({
			sampleCount: 20,
			p95Ms: 12.5,
			budgetMs: 200,
			strictlyBelowBudget: true,
		});
	});

	it.each([200, 200.5])("returns the report and exit 1 for p95 %d", (sample) => {
		const result = run(JSON.stringify([sample]));
		expect(result.status).toBe(1);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toEqual({
			sampleCount: 1,
			p95Ms: sample,
			budgetMs: 200,
			strictlyBelowBudget: false,
		});
	});

	it("accepts a UTF-8 byte order mark on a piped sample file", () => {
		const result = run("\uFEFF[4,12,5]");
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(JSON.parse(result.stdout)).toMatchObject({ sampleCount: 3, p95Ms: 12 });
	});

	it.each(["", "{}", "[]", "[1,-3]", '["15"]'])("rejects invalid input %j", (input) => {
		const result = run(input);
		expect(result.status).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("expected a nonempty JSON array");
	});

	it("rejects a valid array whose input exceeds the byte limit", () => {
		const result = run("[0]".padEnd(32 * 1024 * 1024 + 1));
		expect(result.status).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("input exceeds 32 MiB");
	});

	it("reports the sample count limit for an oversized batch of short durations", () => {
		const result = run(`[${"0,".repeat(1_000_000)}0]`);
		expect(result.status).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("at most 1000000 samples");
	});

	it("prints help without requiring samples and rejects unknown arguments", () => {
		const help = run("", "--", "--help");
		expect(help.status).toBe(0);
		expect(help.stdout).toContain("durations in milliseconds");
		expect(help.stderr).toBe("");
		const bad = run("[5]", "--unknown");
		expect(bad.status).toBe(2);
		expect(bad.stdout).toBe("");
		expect(bad.stderr).toContain("Usage:");
	});
});
