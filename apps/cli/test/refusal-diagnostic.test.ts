import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

const refusalUrl = new URL("../src/refusal.ts", import.meta.url);

function run(script: string) {
	const source = `
		import { Writable } from "node:stream";
		import { diagnostic } from ${JSON.stringify(refusalUrl.href)};
		${script}
	`;
	const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
		encoding: "utf8",
		timeout: 15_000,
		windowsHide: true,
	});
	if (result.error) throw result.error;
	return result;
}

it("keeps the refusal exit status when stderr fails asynchronously", () => {
	const result = run(`
		const stderr = new Writable({
			write(_chunk, _encoding, callback) {
				const failure = Object.assign(new Error("Sink unavailable"), { code: "EPIPE" });
				setImmediate(callback, failure);
			},
			destroy(error, callback) {
				setTimeout(callback, 25, error);
			},
		});
		Object.defineProperty(process, "stderr", { value: stderr });
		process.exitCode = 2;
		diagnostic();
	`);
	expect(result.status).toBe(2);
	expect(result.stderr).toBe("");
});

it("removes its error listener even when an unrelated stderr write is pending", () => {
	const result = run(`
		import assert from "node:assert/strict";
		let finishSeparate;
		const stderr = new Writable({
			write(chunk, _encoding, callback) {
				if (String(chunk) === "separate") finishSeparate = callback;
				else setImmediate(callback);
			},
		});
		Object.defineProperty(process, "stderr", { value: stderr });
		const existingListener = () => {};
		stderr.on("error", existingListener);
		diagnostic();
		stderr.write("separate");
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(typeof finishSeparate, "function");
		assert.deepEqual(stderr.listeners("error"), [existingListener]);
		finishSeparate();
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(stderr.listeners("error"), [existingListener]);
	`);
	expect(result.status).toBe(0);
	expect(result.stderr).toBe("");
});
