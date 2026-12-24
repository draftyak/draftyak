import path from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./nodes.ts";

describe("scheduling probe subprocess", () => {
	const input = "x".repeat(4 * 1024 ** 2);

	it("returns output from a child that reads the complete input", async () => {
		const code = 'process.stdin.setEncoding("utf8"); process.stdin.pipe(process.stdout)';
		await expect(run(process.execPath, ["-e", code], { input: "complete input" })).resolves.toBe(
			"complete input",
		);
	});

	it("returns output from a child with no input", async () => {
		const code = 'process.stdout.write("no input")';
		await expect(run(process.execPath, ["-e", code])).resolves.toBe("no input");
	});

	it("rejects a failed input write even when the child exits successfully", async () => {
		// Stream errors have a code; the helper's own exit error has none.
		await expect(
			run(process.execPath, ["-e", "process.exit(0)"], { input }),
		).rejects.toHaveProperty("code");
	});

	it("reports the child exit and stderr when the input write also fails", async () => {
		const code = 'process.stderr.write("probe failed"); process.exitCode = 9';
		await expect(run(process.execPath, ["-e", code], { input })).rejects.toThrow(
			/exited 9\nprobe failed$/,
		);
	});

	it("retains the spawn error if the child cannot start", async () => {
		const missing = path.join(import.meta.dirname, "missing-probe-test-executable");
		await expect(run(missing, [], { input })).rejects.toMatchObject({ code: "ENOENT" });
	});
});
