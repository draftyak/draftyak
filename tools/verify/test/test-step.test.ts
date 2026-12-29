import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { GIT_REPO_VARS } from "../lib/bootstrap.ts";
import { context as stepContext } from "../lib/context.ts";
import type { Profile, StepContext } from "../lib/registry.ts";
import type { Captured, Invocation, RunOptions } from "../lib/spawn.ts";
import { step } from "../steps/test.ts";
import { step as vendorGuard } from "../steps/vendor-guard.ts";

const selections = [
	["run", "test", "--filter=@draftyak/verify"],
	["run", "test", "--filter=!@draftyak/verify"],
] as const;

function fakeContext(invoke: (index: number) => Promise<number>): {
	readonly context: StepContext;
	readonly calls: string[][];
	readonly environments: (NodeJS.ProcessEnv | undefined)[];
} {
	const calls: string[][] = [];
	const environments: (NodeJS.ProcessEnv | undefined)[] = [];
	const unexpected = async (): Promise<never> => {
		throw new Error("Unexpected verification command");
	};
	return {
		calls,
		environments,
		context: {
			root: ".",
			profile: "default",
			env: {},
			run: unexpected,
			capture: unexpected,
			node: unexpected,
			pnpm: unexpected,
			biome: unexpected,
			turbo: async (args, options) => {
				calls.push([...args]);
				environments.push(options?.env);
				return invoke(calls.length - 1);
			},
		},
	};
}

describe("isolated verification unit-test step", () => {
	it("bounds each workspace selection without changing its coverage or the caller environment", async () => {
		const { context, calls, environments } = fakeContext(async () => 0);
		context.env.TURBO_CONCURRENCY = "64";
		context.env.DYTEST_KEEP = "retained";
		expect(await step.run(context)).toEqual({ status: "passed" });
		expect(calls).toEqual(selections);
		expect(environments).toEqual([{ TURBO_CONCURRENCY: "1" }, { TURBO_CONCURRENCY: "1" }]);
		expect(context.env).toEqual({ TURBO_CONCURRENCY: "64", DYTEST_KEEP: "retained" });
	});

	it.each(["zero", "nonzero", "throw"] as const)(
		"awaits both selections without overlap or early completion after first %s",
		async (firstOutcome) => {
			const first = Promise.withResolvers<number>();
			const second = Promise.withResolvers<number>();
			const firstStarted = Promise.withResolvers<void>();
			const secondStarted = Promise.withResolvers<void>();
			const { context, calls } = fakeContext(async (index) => {
				if (index === 0) {
					firstStarted.resolve();
					return first.promise;
				}
				if (index === 1) {
					secondStarted.resolve();
					return second.promise;
				}
				throw new Error("Unexpected extra test selection");
			});
			let finished = false;
			const running = step.run(context).finally(() => {
				finished = true;
			});
			const settled = running.then(
				() => "finished",
				() => "rejected",
			);
			try {
				expect(await Promise.race([firstStarted.promise.then(() => "first"), settled])).toBe(
					"first",
				);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(calls).toEqual([selections[0]]);
				expect(finished).toBe(false);
				if (firstOutcome === "throw") first.reject(new Error("DYTEST first test failure"));
				else first.resolve(firstOutcome === "zero" ? 0 : 23);
				expect(await Promise.race([secondStarted.promise.then(() => "second"), settled])).toBe(
					"second",
				);
				expect(calls).toEqual(selections);
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(finished).toBe(false);
				second.resolve(0);
				expect(await running).toEqual(
					firstOutcome === "zero"
						? { status: "passed" }
						: { status: "failed", reason: "unit tests failed" },
				);
				expect(calls).toEqual(selections);
			} finally {
				first.resolve(0);
				second.resolve(0);
				await running.catch(() => {});
			}
		},
	);

	it.each([
		[0, 0],
		[23, 0],
		[0, 17],
		[23, 17],
	])("runs both selections exactly once for exit codes %i and %i", async (first, second) => {
		const { context, calls } = fakeContext(async (index) => {
			if (index === 0) return first;
			if (index === 1) return second;
			throw new Error("Unexpected extra test selection");
		});
		expect(await step.run(context)).toEqual(
			first === 0 && second === 0
				? { status: "passed" }
				: { status: "failed", reason: "unit tests failed" },
		);
		expect(calls).toEqual(selections);
	});

	it.each([0, 1])(
		"keeps an exception in selection %i fatal and still runs both",
		async (failing) => {
			const { context, calls } = fakeContext(async (index) => {
				if (index > 1) throw new Error("Unexpected extra test selection");
				if (index === failing) throw new Error("DYTEST raw failure must not be disclosed");
				return 0;
			});
			expect(await step.run(context)).toEqual({ status: "failed", reason: "unit tests failed" });
			expect(calls).toEqual(selections);
		},
	);
});

// CI's changes job says whether a pull request can affect them (tools/ci-checks/src/changes.ts).
describe("the gate's slow tests", () => {
	it("are the files in parts and two more, left out only when the variable is false, alone only when it is only", () => {
		const text = readFileSync(path.join(import.meta.dirname, "..", "vitest.config.ts"), "utf8");
		expect(text).toContain('process.env.DRAFTYAK_GATE_TESTS === "false" ? slow : [];');
		expect(text).toContain('process.env.DRAFTYAK_GATE_TESTS === "only" && env.mode === "test";');
		const left: string[] = JSON.parse(/^const slow = (\[.+\]);$/m.exec(text)?.[1] ?? "[]");
		expect(left).toEqual([
			"test/*.[0-9]*.test.ts",
			"test/imports.test.ts",
			"test/source-route.test.ts",
		]);
		const files = readdirSync(import.meta.dirname);
		const inParts = files.filter((file) => /^.*\.[0-9].*\.test\.ts$/.test(file));
		const names = inParts.map((file) => file.replace(/\.\d+\.test\.ts$/, ""));
		expect([...new Set(names)].toSorted()).toEqual(["gate", "references", "routes"]);
		expect(files).toEqual(expect.arrayContaining(["imports.test.ts", "source-route.test.ts"]));
	});

	it("are named in the log when they are left out", async () => {
		const log = console.log;
		onTestFinished(() => {
			console.log = log;
		});
		for (const [value, count] of [
			[undefined, 0],
			["true", 0],
			["false", 1],
		] as const) {
			const lines: unknown[] = [];
			console.log = (line: unknown) => lines.push(line);
			const { context, calls } = fakeContext(async () => 0);
			if (value !== undefined) context.env.DRAFTYAK_GATE_TESTS = value;
			expect(await step.run(context)).toEqual({ status: "passed" });
			expect(calls).toEqual(selections);
			expect(lines).toHaveLength(count);
		}
	});

	it("are chosen in the gate's own run alone, so no other package's cache key holds the variable", async () => {
		const log = console.log;
		onTestFinished(() => {
			console.log = log;
		});
		console.log = () => {};
		for (const value of ["true", "false"]) {
			const { context, calls, environments } = fakeContext(async () => 0);
			context.env.DRAFTYAK_GATE_TESTS = value;
			context.env.DRAFTYAK_STRICT_SKIPS = "1";
			expect(await step.run(context)).toEqual({ status: "passed" });
			expect(calls).toEqual(selections);
			// Each turbo run's own env over the step's, as lib/context.ts gives them.
			const given = environments.map((env) => ({ ...context.env, ...env }));
			expect(given.map((env) => env.DRAFTYAK_GATE_TESTS)).toEqual([value, undefined]);
			expect(given.map((env) => env.DRAFTYAK_STRICT_SKIPS)).toEqual(["1", "1"]);
		}
	});
});

// vendor-guard's git, through the step context: git acts on the repository, index or tree that a
// caller's GIT_DIR and the like name, which a git hook exports.
describe("vendor-guard's git", () => {
	it("runs vendor-guard's git with no repository variable of the caller", async () => {
		const gits: NodeJS.ProcessEnv[] = [];
		const take = async (invocation: Invocation, options?: RunOptions): Promise<Captured> => {
			if (invocation.command === "git") gits.push(options?.env ?? {});
			// On an item branch whose base exists, so both git children run.
			return { code: 0, stdout: "m0-01-probe\n", stderr: "" };
		};
		const parent = {
			...process.env,
			GIT_DIR: "/elsewhere/.git",
			GIT_WORK_TREE: "/elsewhere",
			GIT_INDEX_FILE: "/elsewhere/index",
		};
		const probe: Profile = { name: "probe", description: "", select: () => [] };
		const ctx = stepContext(probe, async () => 0, parent, undefined, take);
		expect(await vendorGuard.run(ctx)).toEqual({ status: "passed" });
		const named = gits.map((env) =>
			Object.keys(env).filter((name) => GIT_REPO_VARS.includes(name.toUpperCase())),
		);
		expect(named).toEqual([[], []]);
		expect(gits.map((env) => env.GIT_OPTIONAL_LOCKS)).toEqual(["0", "0"]);
	});
});
