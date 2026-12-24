import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { execSync } from "../exec.ts";

vi.mock("node:child_process", { spy: true });

it("throws the original abort reason before starting a synchronous child", () => {
	const reason = new Error("synthetic cancellation");
	const signal = AbortSignal.abort(reason);
	assert.throws(
		() => execSync(process.execPath, ["-e", "process.exit(0)"], { signal }),
		(error) => error === reason,
	);
	expect(spawnSync).not.toHaveBeenCalled();
});

it("runs a synchronous child with a live signal", () => {
	const { signal } = new AbortController();
	const result = execSync(process.execPath, ["-e", 'process.stdout.write("fixture")'], { signal });
	expect(result).toEqual({ code: 0, stdout: "fixture", stderr: "", timedOut: false });
	expect(spawnSync).toHaveBeenCalledTimes(1);
});
