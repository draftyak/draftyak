import type { Step } from "../lib/registry.ts";

export const step: Step = {
	name: "test",
	order: 30,
	profiles: ["default", "cheap"],
	run: async (ctx) => {
		let failed = false;
		if (ctx.env.DRAFTYAK_GATE_TESTS === "false")
			console.log("test: without the gate's slow tests, which read nothing this change touches");
		// Finish repository-wide policy checks before other package tests begin. They alone get
		// DRAFTYAK_GATE_TESTS: turbo.json puts every DRAFTYAK_* variable into a test's cache key, and no
		// other package's result depends on this one.
		for (const [filter, own] of [
			["--filter=@draftyak/verify", {}],
			["--filter=!@draftyak/verify", { DRAFTYAK_GATE_TESTS: undefined }],
		] as const) {
			const env = { TURBO_CONCURRENCY: "1", ...own };
			try {
				if ((await ctx.turbo(["run", "test", filter], { env })) !== 0) failed = true;
			} catch {
				failed = true;
			}
		}
		return failed ? { status: "failed", reason: "unit tests failed" } : { status: "passed" };
	},
};
