import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { runDoctor } from "../doctor.ts";

vi.mock("../node-version.ts", () => ({
	loadNodePolicy: () => ({ minimum: "99.0.0", classify: () => "unsupported" }),
}));

test.each(["available", "unavailable"])(
	"returns exit 2 after a report write fails with the diagnostic sink %s",
	async (sink) => {
		const diagnostics: string[] = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			diagnostics.push(String(chunk));
			if (sink === "unavailable") throw new Error("DYTEST diagnostic sink unavailable");
			return true;
		});
		const report = vi.fn(() => {
			throw new Error("DYTEST report sink unavailable");
		});

		let exit: number;
		try {
			exit = await runDoctor([], report);
		} finally {
			stderr.mockRestore();
		}
		expect(exit).toBe(2);
		expect(report).toHaveBeenCalledTimes(1);
		expect(diagnostics).toEqual(["Doctor runtime policy or implementation is unavailable.\n"]);
	},
);

test("returns exit 2 when its error output is a closed pipe", async () => {
	const script = `
		for await (const _ of process.stdin);
		Object.defineProperty(process, "version", { value: "v0.0.0" });
		const { runDoctor } = await import(${JSON.stringify(new URL("../doctor.ts", import.meta.url).href)});
		process.exitCode = await runDoctor([], () => {
			throw new Error("DYTEST report sink unavailable");
		});
	`;
	const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
		stdio: ["pipe", "ignore", "pipe"],
	});
	const exit = once(child, "exit");
	child.stderr.destroy();
	await once(child.stderr, "close");
	// The child waits for the end of its input, so it writes only after the pipe is closed.
	child.stdin.end();
	expect(await exit).toEqual([2, null]);
});
